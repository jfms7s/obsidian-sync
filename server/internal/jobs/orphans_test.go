package jobs_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/blob"
	"github.com/jfms7s/obsidian-sync/server/internal/config"
	"github.com/jfms7s/obsidian-sync/server/internal/jobs"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
	"github.com/jfms7s/obsidian-sync/server/internal/syncsvc"
)

var _ jobs.OrphanSweeper = (*blob.FS)(nil)

// orphanGrace is the GC grace period of the orphan tests: blobs written more
// than this long ago with no chunk row are orphans.
const orphanGrace = 24 * time.Hour

// orphanFixture is a real store and blob.FS in temp dirs, with one vault.
type orphanFixture struct {
	t     *testing.T
	st    *store.Store
	clk   *storetest.Clock
	root  string
	blobs *blob.FS
	vault store.Vault
	logs  bytes.Buffer
	next  int
}

func newOrphanFixture(t *testing.T) *orphanFixture {
	t.Helper()
	st, clk := storetest.New(t)
	root := t.TempDir()
	blobs, err := blob.NewFS(root)
	if err != nil {
		t.Fatal(err)
	}
	user := storetest.SeedUser(t, st, "alice")
	return &orphanFixture{t: t, st: st, clk: clk, root: root, blobs: blobs, vault: storetest.SeedVault(t, st, user.ID)}
}

// runner builds a runner over st and blobs with the orphan sweep on.
func (f *orphanFixture) runner(st jobs.Store, blobs blob.Store) *jobs.Runner {
	return jobs.New(st, blobs, jobs.Config{
		Interval:     time.Hour,
		Retention:    config.Retention{TrashDays: 30},
		GCGrace:      orphanGrace,
		ChunkBlobKey: syncsvc.IsBlobKey,
	}, f.clk.Now, slog.New(slog.NewTextHandler(&f.logs, nil)))
}

func (f *orphanFixture) run(r *jobs.Runner) {
	f.t.Helper()
	if err := r.RunOnce(context.Background()); err != nil {
		f.t.Fatal(err)
	}
}

// blob writes a blob under a fresh key of the upload path's shape, last
// modified age ago, and returns its key.
func (f *orphanFixture) blob(age time.Duration) string {
	f.t.Helper()
	f.next++
	h := fmt.Sprintf("%032x", f.next)
	key := f.vault.ID + "/" + h[:2] + "/" + h
	f.write(key, age)
	return key
}

func (f *orphanFixture) write(key string, age time.Duration) {
	f.t.Helper()
	if err := f.blobs.Put(context.Background(), key, bytes.NewReader([]byte("cipher"))); err != nil {
		f.t.Fatal(err)
	}
	when := time.Now().Add(-age)
	if err := os.Chtimes(filepath.Join(f.root, filepath.FromSlash(key)), when, when); err != nil {
		f.t.Fatal(err)
	}
}

// row records a chunk row for key, as PutChunk does after writing the blob.
func (f *orphanFixture) row(key string) {
	f.t.Helper()
	if _, err := f.st.InsertChunk(context.Background(), store.Chunk{VaultID: f.vault.ID, ChunkID: chunkIDOf(key), BlobKey: key, Size: 6}); err != nil {
		f.t.Fatal(err)
	}
}

func (f *orphanFixture) exists(key string) bool {
	f.t.Helper()
	rc, err := f.blobs.Get(context.Background(), key)
	if errors.Is(err, blob.ErrNotFound) {
		return false
	}
	if err != nil {
		f.t.Fatal(err)
	}
	rc.Close()
	return true
}

// anchor stores a blob with a chunk row, so the database is not empty.
func (f *orphanFixture) anchor() string {
	f.t.Helper()
	key := f.blob(48 * time.Hour)
	f.row(key)
	return key
}

func TestRunOnceDeletesOldOrphanedBlobs(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	f.run(f.runner(f.st, f.blobs))
	if f.exists(orphan) {
		t.Fatal("orphaned blob older than the grace period survived")
	}
	if !strings.Contains(f.logs.String(), `level=INFO msg="deleted orphaned blobs" removed=1`) {
		t.Errorf("missing log:\n%s", f.logs.String())
	}
}

// A blob is written before its row is inserted, so a young blob without a
// row may belong to an upload still in progress.
func TestRunOnceKeepsYoungOrphanedBlobs(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	young := f.blob(orphanGrace - time.Hour)
	f.run(f.runner(f.st, f.blobs))
	if !f.exists(young) {
		t.Fatal("blob younger than the grace period was deleted")
	}
	if strings.Contains(f.logs.String(), "orphaned") {
		t.Errorf("unexpected log:\n%s", f.logs.String())
	}
}

// A blob with a chunk row is kept however old its file is (a chunk
// re-uploaded long after it was first stored keeps its old file).
func TestRunOnceKeepsBlobsWithChunkRows(t *testing.T) {
	f := newOrphanFixture(t)
	var keys []string
	for range 3 {
		k := f.blob(30 * 24 * time.Hour)
		f.row(k)
		keys = append(keys, k)
	}
	f.run(f.runner(f.st, f.blobs))
	for _, k := range keys {
		if !f.exists(k) {
			t.Errorf("blob %s with a chunk row was deleted", k)
		}
	}
}

// rowAfterWalk is a blob.FS whose walk inserts a chunk row for one key right
// after reporting it, like an upload whose InsertChunk lands just after the
// sweep saw its blob.
type rowAfterWalk struct {
	*blob.FS
	key   string
	onKey func()
}

func (b rowAfterWalk) WalkKeys(ctx context.Context, olderThan time.Duration, fn func(string) error) error {
	return b.FS.WalkKeys(ctx, olderThan, func(key string) error {
		if err := fn(key); err != nil {
			return err
		}
		if key == b.key {
			b.onKey()
		}
		return nil
	})
}

// The sweep checks for rows right before it deletes, not only while it
// walks: a row that appears after the walk saw the blob keeps the blob.
func TestRunOnceKeepsBlobWhoseRowAppearsAfterTheWalk(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	late := f.blob(orphanGrace + time.Hour)
	orphan := f.blob(orphanGrace + time.Hour)
	inserted := false
	blobs := rowAfterWalk{FS: f.blobs, key: late, onKey: func() { f.row(late); inserted = true }}
	f.run(f.runner(f.st, blobs))
	if !inserted {
		t.Fatal("setup: the walk never reported the blob")
	}
	if !f.exists(late) {
		t.Fatal("blob whose row appeared after the walk was deleted")
	}
	if f.exists(orphan) {
		t.Fatal("the sweep did not run: the other orphan survived")
	}
}

// One pass deletes at most the cap; the rest wait for the next sweep.
func TestRunOnceCapsOrphanDeletesPerPass(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	var orphans []string
	for range 5 {
		orphans = append(orphans, f.blob(orphanGrace+time.Hour))
	}
	count := func() int {
		n := 0
		for _, k := range orphans {
			if f.exists(k) {
				n++
			}
		}
		return n
	}
	r := f.runner(f.st, f.blobs)
	jobs.SetMaxOrphanDeletes(r, 3)
	f.run(r)
	if n := count(); n != 2 {
		t.Fatalf("%d orphans left after a capped pass, want 2", n)
	}
	if !strings.Contains(f.logs.String(), `msg="deleted orphaned blobs" removed=3 capped=true`) {
		t.Errorf("missing capped log:\n%s", f.logs.String())
	}
	r = f.runner(f.st, f.blobs) // a fresh runner sweeps on its first pass
	jobs.SetMaxOrphanDeletes(r, 3)
	f.run(r)
	if n := count(); n != 0 {
		t.Fatalf("%d orphans left after the second pass, want 0", n)
	}
}

// An empty chunks table next to a populated blob directory looks like a
// database that does not belong to these blobs (a wrong database_url, say),
// not like every blob being orphaned: the sweep deletes nothing.
func TestRunOnceSkipsOrphanSweepWithoutChunkRows(t *testing.T) {
	f := newOrphanFixture(t)
	orphan := f.blob(orphanGrace + time.Hour)
	f.run(f.runner(f.st, f.blobs))
	if !f.exists(orphan) {
		t.Fatal("blob deleted although the database has no chunks")
	}
	if !strings.Contains(f.logs.String(), "level=WARN") {
		t.Errorf("missing warning:\n%s", f.logs.String())
	}
}

// Only keys of the shape the upload path writes are reclaimed; other files
// in the blob directory (another key shape, an export made inside it) stay.
func TestRunOnceOnlyReclaimsChunkBlobKeys(t *testing.T) {
	f := newOrphanFixture(t)
	anchor := f.anchor()
	others := []string{"test/" + strings.Repeat("ab", 16), "backup/blobs/" + anchor}
	for _, k := range others {
		f.write(k, 30*24*time.Hour)
	}
	f.run(f.runner(f.st, f.blobs))
	for _, k := range others {
		if !f.exists(k) {
			t.Errorf("%s deleted", k)
		}
	}
}

// Without a key predicate the runner cannot tell chunk blobs from other
// files, so it does not sweep.
func TestRunOnceWithoutChunkBlobKeyDoesNotSweepOrphans(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	r := jobs.New(f.st, f.blobs, jobs.Config{Interval: time.Hour, Retention: config.Retention{TrashDays: 30}, GCGrace: orphanGrace},
		f.clk.Now, discard())
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("orphan deleted without a ChunkBlobKey predicate")
	}
}

func TestRunOnceWithoutLeaseKeepsOrphans(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	if ok, _ := f.st.AcquireLease(context.Background(), jobs.LeaseName, "other", time.Hour); !ok {
		t.Fatal("setup: lease not taken")
	}
	f.run(f.runner(f.st, f.blobs))
	if !f.exists(orphan) {
		t.Fatal("orphan deleted without the lease")
	}
}

// The orphan sweep walks the whole tree, so like the temp sweep it runs on a
// runner's first pass and then at most once a day.
func TestRunOnceSweepsOrphansAtMostDaily(t *testing.T) {
	f := newOrphanFixture(t)
	anchor := f.anchor()
	r := f.runner(f.st, f.blobs)
	f.run(r)
	orphan := f.blob(orphanGrace + time.Hour)
	f.clk.Advance(time.Hour)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("orphan deleted by a second sweep within a day")
	}
	// Keep the anchor's row alive past the chunk GC cutoff.
	if _, err := f.st.TouchChunks(context.Background(), f.vault.ID, [][]byte{chunkIDOf(anchor)}); err != nil {
		t.Fatal(err)
	}
	f.clk.Advance(23 * time.Hour)
	f.run(r)
	if f.exists(orphan) {
		t.Fatal("orphan survived the next day's sweep")
	}
}

// chunkIDOf derives a chunk id from a fixture key; keys differ in their last
// 16 characters.
func chunkIDOf(key string) []byte {
	id := make([]byte, 32)
	copy(id, key[len(key)-16:])
	return id
}
