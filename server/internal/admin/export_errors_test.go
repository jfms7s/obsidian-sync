package admin_test

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/admin"
	"github.com/jfms7s/obsidian-sync/server/internal/blob"
	"github.com/jfms7s/obsidian-sync/server/internal/jobs"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

// faultSnapshot is the real snapshot with one method failing.
type faultSnapshot struct {
	admin.Snapshot
	failOn string
}

func (f faultSnapshot) ReleaseLease(ctx context.Context, name, holder string) error {
	if f.failOn == "ReleaseLease" {
		return errDisk
	}
	return f.Snapshot.ReleaseLease(ctx, name, holder)
}

func (f faultSnapshot) ChunkRefs(ctx context.Context) ([]store.ChunkRef, error) {
	if f.failOn == "ChunkRefs" {
		return nil, errDisk
	}
	return f.Snapshot.ChunkRefs(ctx)
}

func (f faultSnapshot) ExportCounts(ctx context.Context) (store.ExportCounts, error) {
	if f.failOn == "ExportCounts" {
		return store.ExportCounts{}, errDisk
	}
	return f.Snapshot.ExportCounts(ctx)
}

// snapshotFailing opens the real snapshot but fails its method failOn.
func snapshotFailing(failOn string) func(*admin.Deps) {
	return func(d *admin.Deps) {
		open := d.OpenSnapshot
		d.OpenSnapshot = func(ctx context.Context, path string) (admin.Snapshot, error) {
			s, err := open(ctx, path)
			return faultSnapshot{Snapshot: s, failOn: failOn}, err
		}
	}
}

// wantNothingKept fails unless a failed export left out as it found it: gone
// if the export created it, still there and empty if it existed.
func wantNothingKept(t *testing.T, out string, existed bool) {
	t.Helper()
	_, err := os.Stat(out)
	switch {
	case existed && err != nil:
		t.Fatalf("the failed export removed the existing --out: %v", err)
	case !existed && !errors.Is(err, fs.ErrNotExist):
		t.Fatalf("the failed export left %s behind (stat: %v)", out, err)
	}
	if left := dirNames(out); len(left) > 0 {
		t.Fatalf("the failed export left %v in %s", left, out)
	}
}

// wantLeaseFree fails unless another holder can take the maintenance lease.
func wantLeaseFree(t *testing.T, st *store.Store) {
	t.Helper()
	ok, err := st.AcquireLease(ctx, jobs.LeaseName, "other-"+t.Name(), time.Minute)
	if err != nil || !ok {
		t.Fatalf("the export kept the maintenance lease (ok %v, err %v)", ok, err)
	}
	if err := st.ReleaseLease(ctx, jobs.LeaseName, "other-"+t.Name()); err != nil {
		t.Fatal(err)
	}
}

func skipIfRoot(t *testing.T) {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
}

// lockDir makes dir read-only for the rest of the test.
func lockDir(t *testing.T, dir string) {
	t.Helper()
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
}

func TestExitErrorUnwrapsToItsCause(t *testing.T) {
	cause := errors.New("2 chunk blobs already missing")
	var err error = &admin.ExitError{Code: admin.ExitMissingBlobs, Err: cause}
	if !errors.Is(err, cause) || errors.Unwrap(err) != cause || err.Error() != cause.Error() {
		t.Fatalf("ExitError hides its cause: %v", err)
	}
}

// Setups export cannot work with are refused before anything is written.
func TestExportRefusesUnsupportedSetups(t *testing.T) {
	e := newExportEnv(t)
	for name, tc := range map[string]struct {
		args   []string
		mutate func(*admin.Deps)
		want   string
	}{
		"s3 blob backend": {nil, func(d *admin.Deps) { d.Blobs = struct{ blob.Store }{e.blobs} }, "needs the fs blob backend"},
		"no snapshot":     {nil, func(d *admin.Deps) { d.OpenSnapshot = nil }, "export is not available"},
		"prune and out":   {[]string{"--prune", t.TempDir(), "--keep", "1", "--out", t.TempDir()}, nil, "usage"},
		"prune and copy":  {[]string{"--prune", t.TempDir(), "--keep", "1", "--copy"}, nil, "usage"},
	} {
		out := filepath.Join(t.TempDir(), "x")
		args := tc.args
		if args == nil {
			args = []string{"--out", out}
		}
		d, _ := e.deps(func(d *admin.Deps) {
			if tc.mutate != nil {
				tc.mutate(d)
			}
		})
		err := admin.Run(ctx, append([]string{"export"}, args...), d)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%s: err = %v, want it to mention %q", name, err, tc.want)
		}
		if _, err := os.Stat(out); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("%s: the refused export created --out (%v)", name, err)
		}
	}
}

// An --out that is a file is refused, and left as it was.
func TestExportOutIsAFile(t *testing.T) {
	e := newExportEnv(t)
	d, _ := e.deps()
	file := filepath.Join(t.TempDir(), "a-file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := admin.Run(ctx, []string{"export", "--out", file}, d)
	if err == nil || !strings.Contains(err.Error(), "read "+file) || !errors.Is(err, syscall.ENOTDIR) {
		t.Fatalf("err = %v", err)
	}
	if b, _ := os.ReadFile(file); string(b) != "x" {
		t.Fatal("the file given as --out was changed")
	}
}

// An --out that cannot be created is reported with why.
func TestExportOutCannotBeCreated(t *testing.T) {
	skipIfRoot(t)
	e := newExportEnv(t)
	d, _ := e.deps()
	locked := t.TempDir()
	lockDir(t, locked)
	out := filepath.Join(locked, "x")
	err := admin.Run(ctx, []string{"export", "--out", out}, d)
	if err == nil || !strings.Contains(err.Error(), "create "+out) || !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("err = %v", err)
	}
}

// Any failure after the export started keeps nothing (an --out it created is
// removed, an existing empty one emptied again) and gives the lease back.
func TestExportFailuresKeepNothing(t *testing.T) {
	e := newExportEnv(t)
	e.seedFew()
	for name, tc := range map[string]struct {
		mutate   func(*admin.Deps)
		existing bool
		want     string
		is       error
	}{
		"snapshot fails": {func(d *admin.Deps) { d.Store = faultStore{Store: e.st, failOn: "Snapshot"} }, false, "", errDisk},
		"snapshot does not open": {func(d *admin.Deps) {
			d.OpenSnapshot = func(context.Context, string) (admin.Snapshot, error) { return nil, errDisk }
		}, true, "open the snapshot", errDisk},
		"snapshot lease release fails": {snapshotFailing("ReleaseLease"), false, "", errDisk},
		"snapshot chunk list fails":    {snapshotFailing("ChunkRefs"), true, "", errDisk},
		"snapshot counts fail":         {snapshotFailing("ExportCounts"), false, "", errDisk},
		"links not permitted": {func(d *admin.Deps) {
			d.Link = func(oldname, newname string) error {
				return &os.LinkError{Op: "link", Old: oldname, New: newname, Err: syscall.EPERM}
			}
		}, true, "link blob", syscall.EPERM},
	} {
		out := filepath.Join(t.TempDir(), "x")
		if tc.existing {
			out = t.TempDir()
		}
		d, _ := e.deps(tc.mutate)
		err := admin.Run(ctx, []string{"export", "--out", out}, d)
		if !errors.Is(err, tc.is) || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: err = %v, want %v mentioning %q", name, err, tc.is, tc.want)
		}
		wantNothingKept(t, out, tc.existing)
		wantLeaseFree(t, e.st)
	}
}

// An operator's interrupt mid-export stops it, keeps nothing and reports why.
func TestExportCancelledMidway(t *testing.T) {
	interrupt := errors.New("interrupted")
	for name, tc := range map[string]struct {
		cause error
		is    error
	}{
		"with a cause":    {interrupt, interrupt},
		"without a cause": {nil, context.Canceled},
	} {
		t.Run(name, func(t *testing.T) {
			e := newExportEnv(t)
			e.seedFew()
			runCtx, cancel := context.WithCancelCause(ctx)
			defer cancel(nil)
			d, _ := e.deps(func(d *admin.Deps) {
				d.Link = func(oldname, newname string) error {
					cancel(tc.cause)
					return os.Link(oldname, newname)
				}
			})
			out := filepath.Join(t.TempDir(), "x")
			err := admin.Run(runCtx, []string{"export", "--out", out}, d)
			if !errors.Is(err, tc.is) {
				t.Fatalf("err = %v, want %v", err, tc.is)
			}
			wantNothingKept(t, out, false)
			wantLeaseFree(t, e.st)
		})
	}
}

// With --copy a blob gone from the live store is listed like a missing link.
func TestExportCopyReportsMissingBlobs(t *testing.T) {
	e := newExportEnv(t)
	e.seedFew()
	gone := e.anyKey()
	if err := os.Remove(filepath.Join(e.blobRoot, gone)); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "x")
	d, _ := e.deps()
	err := admin.Run(ctx, []string{"export", "--out", out, "--copy"}, d)
	var exit *admin.ExitError
	if !errors.As(err, &exit) || exit.Code != admin.ExitMissingBlobs {
		t.Fatalf("err = %v, want exit status 3", err)
	}
	m := readManifest(t, out)
	if missing, _ := m["missing"].([]any); len(missing) != 1 || missing[0].(map[string]any)["blob_key"] != gone {
		t.Fatalf("manifest missing = %v, want %s", m["missing"], gone)
	}
	if m["copied"] != float64(len(e.content)-1) {
		t.Fatalf("manifest = %v", m)
	}
}

// A live blob the export may not read stops a --copy export.
func TestExportCopyFailsOnAnUnreadableBlob(t *testing.T) {
	skipIfRoot(t)
	e := newExportEnv(t)
	e.seedFew()
	locked := filepath.Join(e.blobRoot, e.anyKey())
	if err := os.Chmod(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(t.TempDir(), "x")
	d, _ := e.deps()
	err := admin.Run(ctx, []string{"export", "--out", out, "--copy"}, d)
	if err == nil || !strings.Contains(err.Error(), "copy blob") || !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("err = %v, want a permission error copying the blob", err)
	}
	wantNothingKept(t, out, false)
}

// seedFew gives one user's vault three uploaded chunks: enough for an export
// to link several blobs.
func (e *exportEnv) seedFew() {
	e.t.Helper()
	v := storetest.SeedVault(e.t, e.st, storetest.SeedUser(e.t, e.st, "alice").ID)
	for _, data := range []string{"one", "two", "three"} {
		e.chunk(v.ID, data)
	}
}

// anyKey returns the blob key of one stored chunk.
func (e *exportEnv) anyKey() string {
	for k := range e.content {
		return k
	}
	e.t.Fatal("no chunks seeded")
	return ""
}

// writeExport makes root/name look like an export created at createdAt.
func writeExport(t *testing.T, root, name, manifest string) {
	t.Helper()
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Join(dir, "blobs"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "MANIFEST.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
}

func createdAt(at string) string { return `{"created_at": "` + at + `"}` }

// Prune counts only directories with a readable, dated manifest as exports;
// everything else in the folder is left alone.
func TestExportPruneLeavesWhatIsNotAnExport(t *testing.T) {
	e := newExportEnv(t)
	root := t.TempDir()
	writeExport(t, root, "old", createdAt("2026-10-09T03:00:00Z"))
	writeExport(t, root, "new", createdAt("2026-10-11T03:00:00Z"))
	writeExport(t, root, "garbled", "{not json")
	writeExport(t, root, "undated", createdAt("last tuesday"))
	if err := os.WriteFile(filepath.Join(root, "README"), []byte("backups"), 0o600); err != nil {
		t.Fatal(err)
	}
	d, stdout := e.deps()
	if err := admin.Run(ctx, []string{"export", "--prune", root, "--keep", "1"}, d); err != nil {
		t.Fatal(err)
	}
	if left := strings.Join(dirNames(root), ","); left != "README,garbled,new,undated" {
		t.Fatalf("left = %s, want only the old export gone", left)
	}
	wantOutput(t, stdout.String(), "removed old (exported 2026-10-09T03:00:00Z)", "removed 1 export, kept 1")

	stdout.Reset()
	if err := admin.Run(ctx, []string{"export", "--prune", root, "--keep", "5"}, d); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, stdout.String(), "removed 0 exports, kept 1")
}

func TestExportPruneErrors(t *testing.T) {
	e := newExportEnv(t)
	d, _ := e.deps()
	missing := filepath.Join(t.TempDir(), "nope")
	err := admin.Run(ctx, []string{"export", "--prune", missing, "--keep", "1"}, d)
	if err == nil || !strings.Contains(err.Error(), "read "+missing) || !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("missing folder: err = %v", err)
	}

	skipIfRoot(t)
	root := t.TempDir()
	writeExport(t, root, "old", createdAt("2026-10-09T03:00:00Z"))
	writeExport(t, root, "new", createdAt("2026-10-11T03:00:00Z"))
	lockDir(t, root)
	err = admin.Run(ctx, []string{"export", "--prune", root, "--keep", "1"}, d)
	if err == nil || !strings.Contains(err.Error(), "remove export old") || !errors.Is(err, fs.ErrPermission) {
		t.Fatalf("read-only folder: err = %v", err)
	}
	if left := strings.Join(dirNames(root), ","); left != "new,old" {
		t.Fatalf("left = %s", left)
	}
}
