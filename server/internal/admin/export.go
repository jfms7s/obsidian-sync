package admin

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/jobs"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
)

const (
	// exportLeaseTTL bounds how long a crashed export keeps maintenance off;
	// a running export renews the lease every exportLeaseRenew.
	exportLeaseTTL   = 10 * time.Minute
	exportLeaseRenew = 2 * time.Minute
	// exportLeasePoll is how often a waiting export asks for the lease again.
	exportLeasePoll = time.Second
	manifestName    = "MANIFEST.json"
	// ExitMissingBlobs is the exit status of an export that completed but
	// found chunk blobs already missing from the live store.
	ExitMissingBlobs = 3
)

// ExitError carries a process exit status other than 1.
type ExitError struct {
	Code int
	Err  error
}

func (e *ExitError) Error() string { return e.Err.Error() }
func (e *ExitError) Unwrap() error { return e.Err }

// Snapshot is the exported copy of the database, opened to list what it
// references.
type Snapshot interface {
	ChunkRefs(ctx context.Context) ([]store.ChunkRef, error)
	ExportCounts(ctx context.Context) (store.ExportCounts, error)
	ReleaseLease(ctx context.Context, name, holder string) error
	Close() error
}

// blobFiles is a blob store whose blobs are files (blob.FS).
type blobFiles interface {
	Path(key string) (string, error)
}

// Manifest is MANIFEST.json, written last: an export without one is
// incomplete.
type Manifest struct {
	ServerVersion string `json:"server_version"`
	CreatedAt     string `json:"created_at"`
	store.ExportCounts
	Linked  int            `json:"linked"`
	Copied  int            `json:"copied"`
	Missing []MissingChunk `json:"missing"`
}

// MissingChunk is a chunk the database lists whose blob was not in the live
// store when the export ran.
type MissingChunk struct {
	VaultID string `json:"vault_id"`
	ChunkID string `json:"chunk_id"`
	BlobKey string `json:"blob_key"`
}

// exportOptions are export's parsed flags.
type exportOptions struct {
	out     string
	copyAll bool
	wait    time.Duration
	prune   string
	keep    int
}

func parseExportOptions(args []string) (exportOptions, error) {
	fs := flag.NewFlagSet("export", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var o exportOptions
	fs.StringVar(&o.out, "out", "", "")
	fs.BoolVar(&o.copyAll, "copy", false, "")
	fs.DurationVar(&o.wait, "wait", 2*time.Minute, "")
	fs.StringVar(&o.prune, "prune", "", "")
	fs.IntVar(&o.keep, "keep", -1, "")
	if err := fs.Parse(args); err != nil || fs.NArg() > 0 {
		return exportOptions{}, errUsage
	}
	return o, nil
}

// checkPrune validates the flags of a --prune run.
func (o exportOptions) checkPrune() error {
	if o.out != "" || o.copyAll {
		return errUsage
	}
	if o.keep < 1 {
		return errors.New("--prune needs --keep N, the number of newest exports to keep (at least 1)")
	}
	return nil
}

// checkExport validates the flags of a writing run, and that d can export.
func (o exportOptions) checkExport(d Deps) (blobFiles, error) {
	if o.keep != -1 {
		return nil, errUsage
	}
	if o.out == "" {
		return nil, errors.New("--out DIR is required: the new export's directory")
	}
	if !strings.HasPrefix(d.DatabaseURL, "file:") {
		return nil, errors.New("export needs the local database file; for a libsql:// or http(s):// database, back it up on the database server")
	}
	files, ok := d.Blobs.(blobFiles)
	if !ok {
		return nil, errors.New("export needs the fs blob backend")
	}
	if d.OpenSnapshot == nil {
		return nil, errors.New("export is not available")
	}
	return files, nil
}

// export writes a backup that obsync serve can start from (--out), or
// removes old ones (--prune).
func export(ctx context.Context, args []string, d Deps) error {
	o, err := parseExportOptions(args)
	if err != nil {
		return err
	}
	if o.prune != "" {
		if err := o.checkPrune(); err != nil {
			return err
		}
		return exportPrune(o.prune, o.keep, d)
	}
	files, err := o.checkExport(d)
	if err != nil {
		return err
	}
	return exportTo(ctx, o.out, o.copyAll, o.wait, files, d)
}

func exportTo(ctx context.Context, out string, copyAll bool, wait time.Duration, files blobFiles, d Deps) (err error) {
	created, err := prepareExportDir(out)
	if err != nil {
		return err
	}
	// A failed export leaves nothing behind: removing the links in it never
	// touches live blobs.
	defer func() {
		var exit *ExitError
		if err != nil && !errors.As(err, &exit) {
			cleanExportDir(out, created)
		}
	}()

	holder := "export-" + ids.New()
	ctx, release, err := holdExportLease(ctx, d, holder, wait)
	if err != nil {
		return err
	}
	defer release()

	dbPath := filepath.Join(out, "meta.db")
	if err := d.Store.Snapshot(ctx, dbPath); err != nil {
		return exportErr(ctx, err)
	}
	refs, counts, err := readSnapshot(ctx, d, dbPath, holder)
	if err != nil {
		return exportErr(ctx, err)
	}

	m := Manifest{ServerVersion: d.Version, CreatedAt: now(d).UTC().Format(time.RFC3339), ExportCounts: counts, Missing: []MissingChunk{}}
	if err := linkBlobs(ctx, out, refs, copyAll, files, d, &m); err != nil {
		return err
	}
	if err := writeManifest(out, m); err != nil {
		return err
	}
	return reportExport(d, out, m)
}

// holdExportLease takes the maintenance lease and keeps it renewed. The
// returned context ends if the lease is lost; release stops the renewal and
// gives the lease back.
func holdExportLease(ctx context.Context, d Deps, holder string, wait time.Duration) (context.Context, func(), error) {
	if err := acquireExportLease(ctx, d.Store, holder, wait); err != nil {
		return ctx, nil, err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	renewDone := make(chan struct{})
	go func() {
		defer close(renewDone)
		renewExportLease(ctx, d.Store, holder, leaseRenew(d), cancel)
	}()
	release := func() {
		cancel(nil)
		<-renewDone
		rctx, rcancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer rcancel()
		if rerr := d.Store.ReleaseLease(rctx, jobs.LeaseName, holder); rerr != nil {
			fmt.Fprintf(d.Stdout, "warning: could not release the maintenance lease (it expires in %s): %v\n", exportLeaseTTL, rerr)
		}
	}
	return ctx, release, nil
}

// blobLinker places the export's blobs, recording what it did in m.
type blobLinker struct {
	root        string
	dirs        map[string]bool
	copyAll     bool
	link        func(oldname, newname string) error
	files       blobFiles
	stdout      io.Writer
	m           *Manifest
	toldCrossFS bool
}

// linkBlobs hard-links (or copies) every referenced blob into out/blobs.
func linkBlobs(ctx context.Context, out string, refs []store.ChunkRef, copyAll bool, files blobFiles, d Deps, m *Manifest) error {
	link := d.Link
	if link == nil {
		link = os.Link
	}
	b := &blobLinker{
		root: filepath.Join(out, "blobs"), copyAll: copyAll, link: link, files: files, stdout: d.Stdout, m: m,
	}
	b.dirs = map[string]bool{b.root: true}
	if err := os.Mkdir(b.root, 0o700); err != nil {
		return fmt.Errorf("create %s: %w", b.root, err)
	}
	for _, r := range refs {
		if err := ctx.Err(); err != nil {
			return exportErr(ctx, err)
		}
		if err := b.place(r); err != nil {
			return err
		}
	}
	return syncDirs(b.dirs)
}

func (b *blobLinker) place(r store.ChunkRef) error {
	src, err := b.files.Path(r.BlobKey)
	if err != nil {
		return err
	}
	dst := filepath.Join(b.root, filepath.FromSlash(r.BlobKey))
	if err := mkdirs(b.root, filepath.Dir(dst), b.dirs); err != nil {
		return err
	}
	linked, err := placeBlob(src, dst, b.copyAll, b.link)
	if errors.Is(err, fs.ErrNotExist) {
		b.m.Missing = append(b.m.Missing, MissingChunk{VaultID: r.VaultID, ChunkID: hex.EncodeToString(r.ChunkID), BlobKey: r.BlobKey})
		return nil
	}
	if err != nil {
		return err
	}
	b.count(linked)
	return nil
}

func (b *blobLinker) count(linked bool) {
	if linked {
		b.m.Linked++
		return
	}
	b.m.Copied++
	if !b.copyAll && !b.toldCrossFS {
		b.toldCrossFS = true
		fmt.Fprintln(b.stdout, "the export is on another filesystem than the blobs: copying them instead of linking")
	}
}

// reportExport prints the summary; blobs the live store had lost make the
// run exit with ExitMissingBlobs.
func reportExport(d Deps, out string, m Manifest) error {
	counts := m.ExportCounts
	fmt.Fprintf(d.Stdout, "exported %s, %s, %s and %s (%d bytes; %d linked, %d copied) to %s\n",
		plural(int(counts.Users), "user"), plural(int(counts.Vaults), "vault"), plural(int(counts.Versions), "version"),
		plural(int(counts.Chunks), "chunk"), counts.ChunkBytes, m.Linked, m.Copied, out)
	if n := len(m.Missing); n > 0 {
		return &ExitError{Code: ExitMissingBlobs, Err: fmt.Errorf(
			"%s already missing from the live store; the export is otherwise complete and lists them in %s",
			plural(n, "chunk blob"), filepath.Join(out, manifestName))}
	}
	return nil
}

// exportErr reports why the context ended when it did (the lease was lost),
// or err.
func exportErr(ctx context.Context, err error) error {
	if cause := context.Cause(ctx); cause != nil && !errors.Is(cause, context.Canceled) {
		return cause
	}
	return err
}

// prepareExportDir creates out (private to the server's user) or accepts it
// empty. created says whether it was made here.
func prepareExportDir(out string) (created bool, err error) {
	entries, err := os.ReadDir(out)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		if err := os.MkdirAll(out, 0o700); err != nil {
			return false, fmt.Errorf("create %s: %w", out, err)
		}
		return true, nil
	case err != nil:
		return false, fmt.Errorf("read %s: %w", out, err)
	case len(entries) > 0:
		return false, fmt.Errorf("%s is not empty: export into a new directory", out)
	}
	return false, nil
}

func cleanExportDir(out string, created bool) {
	if created {
		_ = os.RemoveAll(out)
		return
	}
	entries, _ := os.ReadDir(out)
	for _, e := range entries {
		_ = os.RemoveAll(filepath.Join(out, e.Name()))
	}
}

// acquireExportLease takes the maintenance lease, waiting up to wait while a
// maintenance pass (or another export) holds it.
func acquireExportLease(ctx context.Context, st Store, holder string, wait time.Duration) error {
	deadline := time.Now().Add(wait)
	for {
		ok, err := st.AcquireLease(ctx, jobs.LeaseName, holder, exportLeaseTTL)
		if err != nil {
			return err
		}
		if ok {
			return nil
		}
		left := time.Until(deadline)
		if left <= 0 {
			return errors.New("maintenance is running; try again (or wait longer with --wait)")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(min(left, exportLeasePoll)):
		}
	}
}

// renewExportLease keeps the lease until ctx ends. Losing it (a renewal
// refused or failing) cancels the export: maintenance could then delete
// chunks the snapshot lists.
func renewExportLease(ctx context.Context, st Store, holder string, every time.Duration, cancel context.CancelCauseFunc) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		ok, err := st.AcquireLease(ctx, jobs.LeaseName, holder, exportLeaseTTL)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			cancel(fmt.Errorf("could not renew the maintenance lease during the export, so nothing was kept; try again: %w", err))
			return
		}
		if !ok {
			cancel(errors.New("lost the maintenance lease during the export, so nothing was kept; try again"))
			return
		}
	}
}

// readSnapshot lists the snapshot's chunks and counts, and drops this
// export's lease from it: a server started on the export must not wait for
// the lease to expire.
func readSnapshot(ctx context.Context, d Deps, path, holder string) ([]store.ChunkRef, store.ExportCounts, error) {
	snap, err := d.OpenSnapshot(ctx, path)
	if err != nil {
		return nil, store.ExportCounts{}, fmt.Errorf("open the snapshot: %w", err)
	}
	defer snap.Close()
	if err := snap.ReleaseLease(ctx, jobs.LeaseName, holder); err != nil {
		return nil, store.ExportCounts{}, err
	}
	refs, err := snap.ChunkRefs(ctx)
	if err != nil {
		return nil, store.ExportCounts{}, err
	}
	counts, err := snap.ExportCounts(ctx)
	if err != nil {
		return nil, store.ExportCounts{}, err
	}
	return refs, counts, nil
}

// mkdirs creates dir and its parents below root, recording each in dirs so
// they can be synced at the end.
func mkdirs(root, dir string, dirs map[string]bool) error {
	if dirs[dir] {
		return nil
	}
	if parent := filepath.Dir(dir); parent != root && parent != dir {
		if err := mkdirs(root, parent, dirs); err != nil {
			return err
		}
	}
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	dirs[dir] = true
	return nil
}

// placeBlob links src to dst, or copies it when asked to or when the two are
// on different filesystems. A missing src is fs.ErrNotExist.
func placeBlob(src, dst string, copyAll bool, link func(string, string) error) (linked bool, err error) {
	if !copyAll {
		err := link(src, dst)
		if err == nil {
			return true, nil
		}
		if !errors.Is(err, syscall.EXDEV) {
			if errors.Is(err, fs.ErrNotExist) {
				return false, fs.ErrNotExist
			}
			return false, fmt.Errorf("link blob: %w", err)
		}
	}
	return false, copyFile(src, dst)
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return fs.ErrNotExist
		}
		return fmt.Errorf("copy blob: %w", err)
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("copy blob: %w", err)
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return fmt.Errorf("copy blob: %w", err)
	}
	if err := out.Sync(); err != nil {
		out.Close()
		return fmt.Errorf("sync blob copy: %w", err)
	}
	if err := out.Close(); err != nil {
		return fmt.Errorf("copy blob: %w", err)
	}
	return nil
}

// syncDirs fsyncs every directory the export created entries in, deepest
// first, then the export directory itself.
func syncDirs(dirs map[string]bool) error {
	list := make([]string, 0, len(dirs))
	for dir := range dirs {
		list = append(list, dir)
	}
	sort.Slice(list, func(i, j int) bool { return len(list[i]) > len(list[j]) })
	for _, dir := range list {
		if err := fsyncDir(dir); err != nil {
			return err
		}
	}
	return nil
}

func fsyncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return fmt.Errorf("sync %s: %w", dir, err)
	}
	defer f.Close()
	if err := f.Sync(); err != nil {
		return fmt.Errorf("sync %s: %w", dir, err)
	}
	return nil
}

// writeManifest writes MANIFEST.json and makes it, and everything before
// it, durable.
func writeManifest(out string, m Manifest) error {
	b, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	p := filepath.Join(out, manifestName)
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return fmt.Errorf("write manifest: %w", err)
	}
	if _, err := f.Write(append(b, '\n')); err != nil {
		f.Close()
		return fmt.Errorf("write manifest: %w", err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return fmt.Errorf("write manifest: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("write manifest: %w", err)
	}
	return fsyncDir(out)
}

// exportPrune removes all but the keep newest exports in root. Only
// directories holding a readable MANIFEST.json count as exports; anything
// else in root is left alone, except what an earlier prune left under
// pruningPrefix, which is removed first.
func exportPrune(root string, keep int, d Deps) error {
	exports, leftovers, err := scanPruneRoot(root)
	if err != nil {
		return err
	}
	for _, name := range leftovers {
		if err := os.RemoveAll(filepath.Join(root, name)); err != nil {
			return fmt.Errorf("remove %s, left by an earlier prune: %w", name, err)
		}
		fmt.Fprintf(d.Stdout, "removed %s (left by an earlier prune)\n", name)
	}
	sort.Slice(exports, func(i, j int) bool { return exports[i].at.After(exports[j].at) })
	removed := 0
	for _, e := range exports[min(keep, len(exports)):] {
		if err := removeExport(root, e.name); err != nil {
			return err
		}
		fmt.Fprintf(d.Stdout, "removed %s (exported %s)\n", e.name, e.at.Format(time.RFC3339))
		removed++
	}
	fmt.Fprintf(d.Stdout, "removed %s, kept %d\n", plural(removed, "export"), len(exports)-removed)
	return nil
}

// foundExport is an export in a prune's root, with when it was made.
type foundExport struct {
	name string
	at   time.Time
}

// scanPruneRoot lists root's exports and the leftovers of earlier prunes.
func scanPruneRoot(root string) (exports []foundExport, leftovers []string, err error) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, nil, fmt.Errorf("read %s: %w", root, err)
	}
	for _, e := range entries {
		switch {
		case !e.IsDir():
		case strings.HasPrefix(e.Name(), pruningPrefix):
			leftovers = append(leftovers, e.Name())
		default:
			if at, ok := exportCreatedAt(filepath.Join(root, e.Name())); ok {
				exports = append(exports, foundExport{e.Name(), at})
			}
		}
	}
	return exports, leftovers, nil
}

// exportCreatedAt is when the export in dir was made, from its manifest;
// false when dir has no readable, dated manifest and so is not an export.
func exportCreatedAt(dir string) (time.Time, bool) {
	b, err := os.ReadFile(filepath.Join(dir, manifestName))
	if err != nil {
		return time.Time{}, false
	}
	var m Manifest
	if json.Unmarshal(b, &m) != nil {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339, m.CreatedAt)
	return at, err == nil
}

// pruningPrefix marks an export a prune has started to remove. Prune moves
// the export to this name before deleting anything in it, so a removal that
// fails part-way never leaves a gutted folder under the export's own name;
// the next prune deletes whatever is left under this name.
const pruningPrefix = ".pruning-"

// removeExport deletes root/name. The rename comes first because it needs
// the same write permission on root as the final unlink: where root refuses
// it, the export is left whole rather than emptied and left in place.
func removeExport(root, name string) error {
	tomb := pruningPrefix + name
	if err := os.Rename(filepath.Join(root, name), filepath.Join(root, tomb)); err != nil {
		return fmt.Errorf("remove export %s: %w", name, err)
	}
	if err := os.RemoveAll(filepath.Join(root, tomb)); err != nil {
		return fmt.Errorf("remove export %s: what is left of it is in %s, which the next prune removes: %w", name, tomb, err)
	}
	return nil
}

func leaseRenew(d Deps) time.Duration {
	if d.LeaseRenew > 0 {
		return d.LeaseRenew
	}
	return exportLeaseRenew
}

func now(d Deps) time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}
