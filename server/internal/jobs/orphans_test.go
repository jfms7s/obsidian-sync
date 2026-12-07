package jobs_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/blob"
	"github.com/jfms7s/obsidian-sync/server/internal/config"
	"github.com/jfms7s/obsidian-sync/server/internal/jobs"
	"github.com/jfms7s/obsidian-sync/server/internal/metrics"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
	"github.com/jfms7s/obsidian-sync/server/internal/syncsvc"
)

var _ jobs.OrphanSweeper = (*blob.FS)(nil)

// orphanGrace is the GC grace period of the orphan tests: blobs written more
// than this long ago with no chunk row are orphans.
const orphanGrace = 24 * time.Hour

// day is how far the tests move the sweep clock to reach the next sweep, and
// the end of a candidate's wait.
const day = 24 * time.Hour

// orphanFixture is a real store and blob.FS in temp dirs, with one vault.
// Blob ages are set on the files by the real clock, as the sweep reads
// them; the sweep's own clock (when it may run, how long a candidate has
// waited) is sweep. clk is the store's clock (touched_at) and the passes'
// now; both clocks start at the same time.
type orphanFixture struct {
	t       *testing.T
	st      *store.Store
	clk     *storetest.Clock
	sweep   *storetest.Clock
	root    string
	blobs   *blob.FS
	vault   store.Vault
	metrics *metrics.Obsync
	logs    bytes.Buffer
	next    int
	// anchorChunk is the chunk id of the anchor blob, once there is one.
	anchorChunk []byte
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
	return &orphanFixture{t: t, st: st, clk: clk, sweep: storetest.NewClock(), root: root, blobs: blobs,
		vault:   storetest.SeedVault(t, st, user.ID),
		metrics: metrics.NewObsync("test", func(context.Context) (metrics.Stats, error) { return metrics.Stats{}, nil })}
}

// runner builds a server's runner (long-running, so the orphan sweep is on)
// over st and blobs, on the fixture's clocks. Its uptime is the time the
// sweep clock has moved on since it was built.
func (f *orphanFixture) runner(st jobs.Store, blobs blob.Store) *jobs.Runner {
	return f.runnerGrace(st, blobs, orphanGrace)
}

func (f *orphanFixture) runnerGrace(st jobs.Store, blobs blob.Store, grace time.Duration) *jobs.Runner {
	r := jobs.New(st, blobs, jobs.Config{
		Interval:     time.Hour,
		Retention:    config.Retention{TrashDays: 30},
		GCGrace:      grace,
		ChunkBlobKey: syncsvc.IsBlobKey,
		Metrics:      f.metrics,
		LongRunning:  true,
	}, f.clk.Now, slog.New(slog.NewTextHandler(&f.logs, nil)))
	jobs.SetSweepClock(r, f.sweep.Now)
	built := f.sweep.Now()
	jobs.SetUptime(r, func() time.Duration { return f.sweep.Now().Sub(built) })
	return r
}

// synced records a client's activity in st an hour after the sweep clock's
// time, as an upload or a commit does.
func (f *orphanFixture) synced(st *store.Store) {
	f.t.Helper()
	f.touchAt(st, f.sweep.Now().Add(time.Hour))
}

// touchAt records a client's activity in st with the store clock at at: it
// touches the anchor's chunk, so touched_at is at. The store clock is moved
// there only for the touch, so the passes' now (and chunk GC) stays put.
func (f *orphanFixture) touchAt(st *store.Store, at time.Time) {
	f.t.Helper()
	if f.anchorChunk == nil {
		f.t.Fatal("setup: no anchor chunk to touch")
	}
	d := at.Sub(f.clk.Now())
	f.clk.Advance(d)
	defer f.clk.Advance(-d)
	exists, err := st.TouchChunks(context.Background(), f.vault.ID, [][]byte{f.anchorChunk})
	if err != nil {
		f.t.Fatal(err)
	}
	if !exists[0] {
		f.t.Fatal("setup: the anchor chunk is not in this database")
	}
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

func (f *orphanFixture) orphans(n int) []string {
	f.t.Helper()
	keys := make([]string, n)
	for i := range keys {
		keys[i] = f.blob(orphanGrace + time.Hour)
	}
	return keys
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

// row records a chunk row for key in st, as PutChunk does after writing the
// blob.
func (f *orphanFixture) row(st *store.Store, key string) {
	f.t.Helper()
	if _, err := st.InsertChunk(context.Background(), store.Chunk{VaultID: f.vault.ID, ChunkID: chunkIDOf(key), BlobKey: key, Size: 6}); err != nil {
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

// left returns how many of keys still have a blob file.
func (f *orphanFixture) left(keys []string) int {
	f.t.Helper()
	n := 0
	for _, k := range keys {
		if f.exists(k) {
			n++
		}
	}
	return n
}

// candidates returns the candidates among keys recorded in st.
func (f *orphanFixture) candidates(st *store.Store, keys ...string) map[string]store.OrphanCandidate {
	f.t.Helper()
	got, err := st.OrphanCandidates(context.Background(), keys)
	if err != nil {
		f.t.Fatal(err)
	}
	return got
}

func (f *orphanFixture) countCandidates(st *store.Store) int {
	f.t.Helper()
	n, err := st.CountOrphanCandidates(context.Background())
	if err != nil {
		f.t.Fatal(err)
	}
	return n
}

// anchor stores an old blob with a chunk row that a head version uses, so
// the database is not empty and chunk GC keeps it at any time.
func (f *orphanFixture) anchor() string {
	f.t.Helper()
	key := f.blob(48 * time.Hour)
	f.row(f.st, key)
	f.anchorChunk = chunkIDOf(key)
	f.next++
	storetest.MustCommit(f.t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(byte(f.next)), nil, chunkIDOf(key)))
	return key
}

func (f *orphanFixture) metric() string {
	f.t.Helper()
	srv := httptest.NewServer(f.metrics.Handler())
	defer srv.Close()
	resp, err := srv.Client().Get(srv.URL + "/metrics")
	if err != nil {
		f.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return string(b)
}

func (f *orphanFixture) wantOrphanMetric(n int) {
	f.t.Helper()
	if want := fmt.Sprintf("\nobsync_maintenance_orphan_blobs_deleted_total %d\n", n); !strings.Contains(f.metric(), want) {
		f.t.Errorf("metrics lack %q", strings.TrimSpace(want))
	}
}

// A sweep only records an orphan; the runner's sweep a day later deletes it.
func TestRunOnceRecordsOrphansBeforeDeletingThem(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	r := f.runner(f.st, f.blobs)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("the first sweep deleted an orphan it had just found")
	}
	c, ok := f.candidates(f.st, orphan)[orphan]
	if !ok || !c.FirstSeen.Equal(f.sweep.Now()) {
		t.Fatalf("candidate = %+v (recorded %v), want one first seen at %v", c, ok, f.sweep.Now())
	}
	if !strings.Contains(f.logs.String(), `level=INFO msg="found blob files no chunk names; they are deleted a day or more from now" found=1`) {
		t.Errorf("missing log:\n%s", f.logs.String())
	}
	f.synced(f.st)

	f.sweep.Advance(day - time.Minute)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("orphan deleted within a day of being found")
	}

	f.sweep.Advance(time.Minute)
	f.run(r)
	if f.exists(orphan) {
		t.Fatal("orphan survived the sweep a day after it was found")
	}
	if len(f.candidates(f.st, orphan)) != 0 {
		t.Fatal("deleted orphan still recorded as a candidate")
	}
	if !strings.Contains(f.logs.String(), `level=INFO msg="deleted orphaned blobs" removed=1 capped=false`) {
		t.Errorf("missing log:\n%s", f.logs.String())
	}
	f.wantOrphanMetric(1)
}

// A candidate waits at least the GC grace period too, when that is longer
// than a day.
func TestRunOnceOrphanWaitsTheGracePeriod(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	grace := 48 * time.Hour
	orphan := f.blob(grace + time.Hour)
	r := f.runnerGrace(f.st, f.blobs, grace)
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(r) // sweeps, but the candidate has waited only a day
	if !f.exists(orphan) {
		t.Fatal("orphan deleted before the grace period passed since it was found")
	}
	f.sweep.Advance(day)
	f.run(r)
	if f.exists(orphan) {
		t.Fatal("orphan survived a sweep the grace period after it was found")
	}
}

// A blob is written before its row is inserted, so a young blob without a
// row may belong to an upload still in progress: it is not even recorded.
func TestRunOnceKeepsYoungOrphanedBlobs(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	young := f.blob(orphanGrace - time.Hour)
	r := f.runner(f.st, f.blobs)
	for range 3 {
		f.run(r)
		f.sweep.Advance(day)
	}
	if !f.exists(young) {
		t.Fatal("blob younger than the grace period was deleted")
	}
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("%d candidates recorded, want none", n)
	}
}

// A blob with a chunk row is kept however old its file is.
func TestRunOnceKeepsBlobsWithChunkRows(t *testing.T) {
	f := newOrphanFixture(t)
	var keys []string
	for range 3 {
		k := f.blob(30 * day)
		f.row(f.st, k)
		keys = append(keys, k)
	}
	r := f.runner(f.st, f.blobs)
	for range 3 {
		f.run(r)
		f.sweep.Advance(day)
	}
	if n := f.left(keys); n != 3 {
		t.Fatalf("%d of 3 blobs with a chunk row left", n)
	}
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("%d candidates recorded, want none", n)
	}
}

// A candidate that got a row by the next sweep is kept and forgotten.
func TestRunOnceForgetsCandidateThatGotARow(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	key := f.blob(orphanGrace + time.Hour)
	r := f.runner(f.st, f.blobs)
	f.run(r)
	f.row(f.st, key)
	f.sweep.Advance(day)
	f.run(r)
	if !f.exists(key) {
		t.Fatal("blob deleted although it now has a row")
	}
	if len(f.candidates(f.st, key)) != 0 {
		t.Fatal("blob with a row still recorded as a candidate")
	}
}

// A candidate whose file is gone by the next complete sweep is forgotten.
func TestRunOnceForgetsCandidateWhoseFileVanished(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	gone := f.blob(orphanGrace + time.Hour)
	stays := f.blob(orphanGrace + time.Hour)
	r := f.runner(f.st, f.blobs)
	f.run(r)
	if err := f.blobs.Delete(context.Background(), gone); err != nil {
		t.Fatal(err)
	}
	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(r)
	if len(f.candidates(f.st, gone)) != 0 {
		t.Fatal("candidate whose file vanished is still recorded")
	}
	if f.exists(stays) {
		t.Fatal("the sweep did not run: the other orphan survived")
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

// The sweep checks for rows after the walk, not while it walks: a row that
// appears after the walk saw the blob keeps the blob.
func TestRunOnceKeepsBlobWhoseRowAppearsAfterTheWalk(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	late := f.blob(orphanGrace + time.Hour)
	orphan := f.blob(orphanGrace + time.Hour)
	r := f.runner(f.st, f.blobs)
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	inserted := false
	jobs.SetBlobs(r, rowAfterWalk{FS: f.blobs, key: late, onKey: func() { f.row(f.st, late); inserted = true }})
	f.run(r)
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

// hookStore runs onCandidates when the sweep looks its candidates up, which
// is after its first row check and before the re-check it deletes on.
type hookStore struct {
	*store.Store
	onCandidates func()
}

func (s *hookStore) OrphanCandidates(ctx context.Context, keys []string) (map[string]store.OrphanCandidate, error) {
	if s.onCandidates != nil {
		s.onCandidates()
	}
	return s.Store.OrphanCandidates(ctx, keys)
}

// Right before deleting, the sweep looks for rows once more: a row that
// appears after the batch's first check keeps the blob, which is forgotten.
func TestRunOnceRechecksRowsBeforeDeleting(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	late := f.blob(orphanGrace + time.Hour)
	hs := &hookStore{Store: f.st}
	r := f.runner(hs, f.blobs)
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	hs.onCandidates = func() { f.row(f.st, late); hs.onCandidates = nil }
	f.run(r)
	if !f.exists(late) {
		t.Fatal("blob whose row appeared before the delete was deleted")
	}
	if len(f.candidates(f.st, late)) != 0 {
		t.Fatal("blob with a row still recorded as a candidate")
	}
}

// Restarting the server, or running obsync admin maintenance run, does not
// sweep again within a day of the last sweep; and a new process does not
// delete candidates another process recorded, it starts their wait over.
func TestRunOnceNewRunnerOnTheSameDatabase(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	first := f.blob(orphanGrace + time.Hour)
	f.run(f.runner(f.st, f.blobs))
	by := f.candidates(f.st, first)[first].SeenBy

	second := f.blob(orphanGrace + time.Hour)
	restarted := f.runner(f.st, f.blobs)
	f.sweep.Advance(time.Hour)
	f.run(restarted)
	if len(f.candidates(f.st, second)) != 0 {
		t.Fatal("a restarted runner swept again within a day")
	}

	f.sweep.Advance(day)
	f.run(restarted)
	if f.left([]string{first, second}) != 2 {
		t.Fatal("a restarted runner deleted an orphan it had not waited a day on")
	}
	c := f.candidates(f.st, first)[first]
	if c.SeenBy == by || !c.FirstSeen.Equal(f.sweep.Now()) {
		t.Fatalf("candidate = %+v, want it re-recorded by the new runner at %v", c, f.sweep.Now())
	}

	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(restarted)
	if n := f.left([]string{first, second}); n != 0 {
		t.Fatalf("%d orphans left a day after the new runner recorded them", n)
	}
}

// A restore drill: an export (an old copy of the database) started with the
// environment still pointing at the live blob directory. Blobs uploaded
// since the copy have no row in it. A drill server restarted every day
// deletes nothing; the live server goes on deleting only its own orphans.
func TestRunOnceOnAnOldCopyOfTheDatabaseDeletesNothing(t *testing.T) {
	ctx := context.Background()
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	live := f.runner(f.st, f.blobs)
	f.run(live) // records orphan
	copyPath := filepath.Join(t.TempDir(), "meta.db")
	if err := f.st.Snapshot(ctx, copyPath); err != nil {
		t.Fatal(err)
	}
	// Uploads after the copy: rows in the live database only. Their blobs
	// are old enough to be orphan candidates in the copy.
	uploaded := make([]string, 3)
	for i := range uploaded {
		uploaded[i] = f.blob(orphanGrace + time.Hour)
		f.row(f.st, uploaded[i])
	}
	f.synced(f.st) // the live server's clients go on syncing

	exported, err := store.Open(ctx, store.Options{URL: "file:" + copyPath, Now: f.clk.Now})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = exported.Close() })
	for range 3 {
		f.sweep.Advance(day)
		f.run(f.runner(exported, f.blobs)) // a drill server started that day
	}
	if n := f.left(uploaded); n != 3 {
		t.Fatalf("drills on an old copy of the database deleted %d live blobs", 3-n)
	}
	if !f.exists(orphan) {
		t.Fatal("a drill deleted an orphan the live server had recorded")
	}
	if !strings.Contains(f.logs.String(), `found=3`) {
		t.Errorf("the drill did not report the blobs it found:\n%s", f.logs.String())
	}

	f.run(live)
	if f.exists(orphan) {
		t.Fatal("the live server did not delete its orphan")
	}
	if n := f.left(uploaded); n != 3 {
		t.Fatalf("the live server deleted %d blobs with rows", 3-n)
	}
}

// exportOf copies st's database, as obsync admin export does, and opens the
// copy on the fixture's store clock.
func (f *orphanFixture) exportOf(st *store.Store) *store.Store {
	f.t.Helper()
	ctx := context.Background()
	path := filepath.Join(f.t.TempDir(), "meta.db")
	if err := st.Snapshot(ctx, path); err != nil {
		f.t.Fatal(err)
	}
	exported, err := store.Open(ctx, store.Options{URL: "file:" + path, Now: f.clk.Now})
	if err != nil {
		f.t.Fatal(err)
	}
	f.t.Cleanup(func() { _ = exported.Close() })
	return exported
}

// uploads stores n old blobs with rows in st only, as uploads to the live
// server after an export.
func (f *orphanFixture) uploads(st *store.Store, n int) []string {
	f.t.Helper()
	keys := f.orphans(n)
	for _, k := range keys {
		f.row(st, k)
	}
	return keys
}

const (
	heldIdleLog   = `level=INFO msg="held back deleting orphaned blobs: no chunk was uploaded or committed in this database since they were found"`
	heldUptimeLog = `level=INFO msg="held back deleting orphaned blobs: this process has not run for their whole wait"`
)

// A restore drill server left running for days against the live blob
// directory, with no client syncing to it. The blobs uploaded since the
// export have no row in its database, and they wait out their day as its
// candidates in a process that has run long enough. But nothing touches a
// chunk in its database after it found them, so it deletes none, and says
// so once per sweep.
func TestRunOnceDrillWithoutClientsDeletesNothing(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	exported := f.exportOf(f.st)
	uploaded := f.uploads(f.st, 3)
	f.synced(f.st) // the live server's clients go on syncing
	drill := f.runner(exported, f.blobs)
	f.run(drill)
	if n := f.countCandidates(exported); n != 3 {
		t.Fatalf("setup: the drill recorded %d candidates, want 3", n)
	}
	for i := range 3 {
		f.sweep.Advance(day) // the drill has run as long as the wait
		f.logs.Reset()
		f.run(drill)
		if n := f.left(uploaded); n != 3 {
			t.Fatalf("day %d: a drill with no clients deleted %d live blobs", i+1, 3-n)
		}
		if got := strings.Count(f.logs.String(), heldIdleLog+" held=3"); got != 1 {
			t.Fatalf("day %d: %d held-back logs, want 1:\n%s", i+1, got, f.logs.String())
		}
	}
}

// A client syncing to the database after a candidate was recorded is what
// tells a database in use from a stale copy: the same drill, with a client
// syncing to it after it found the blobs, deletes them a day later.
func TestRunOnceDeletesOrphansAfterChunkActivity(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	exported := f.exportOf(f.st)
	uploaded := f.uploads(f.st, 3)
	drill := f.runner(exported, f.blobs)
	f.run(drill)
	f.synced(exported)
	f.sweep.Advance(day)
	f.run(drill)
	if n := f.left(uploaded); n != 0 {
		t.Fatalf("%d of 3 rowless blobs left after chunk activity in the database", n)
	}
	if strings.Contains(f.logs.String(), "held back") {
		t.Errorf("unexpected held-back log:\n%s", f.logs.String())
	}
}

// Activity only before a candidate was recorded does not count: the
// database must have been used since.
func TestRunOnceChunkActivityBeforeTheCandidateDoesNotCount(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	exported := f.exportOf(f.st)
	uploaded := f.uploads(f.st, 3)
	f.synced(exported)             // an hour from now
	f.sweep.Advance(2 * time.Hour) // the drill finds the blobs after that
	drill := f.runner(exported, f.blobs)
	f.run(drill)
	f.sweep.Advance(day)
	f.run(drill)
	if n := f.left(uploaded); n != 3 {
		t.Fatalf("activity before the blobs were found let %d be deleted", 3-n)
	}
	if !strings.Contains(f.logs.String(), heldIdleLog+" held=3") {
		t.Errorf("missing held-back log:\n%s", f.logs.String())
	}
}

// A drill on a host whose clock is behind the live server's: the export
// carries touched_at values written by the live server's clock, which lie
// after anything the drill's clock reads, so "activity after the candidate
// was recorded" by that comparison alone holds without any client. The
// drill deletes nothing until MAX(touched_at) in its database moves past
// what it was at the drill's first sweep, which takes a client; once one
// touches a chunk later than that, the candidates go.
func TestRunOnceSkewedCopyDeletesNothingWithoutNewActivity(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	ahead := f.sweep.Now().Add(30 * day) // the live host's clock is a month ahead
	f.touchAt(f.st, ahead)               // the live server's clients sync
	exported := f.exportOf(f.st)
	uploaded := f.uploads(f.st, 3)
	drill := f.runner(exported, f.blobs)
	f.run(drill)
	if n := f.countCandidates(exported); n != 3 {
		t.Fatalf("setup: the drill recorded %d candidates, want 3", n)
	}
	for i := range 3 {
		f.sweep.Advance(day)
		f.logs.Reset()
		f.run(drill)
		if n := f.left(uploaded); n != 3 {
			t.Fatalf("day %d: a drill on a copy from a clock ahead deleted %d live blobs", i+1, 3-n)
		}
		if !strings.Contains(f.logs.String(), heldIdleLog+" held=3") {
			t.Fatalf("day %d: missing held-back log:\n%s", i+1, f.logs.String())
		}
	}

	f.touchAt(exported, ahead.Add(time.Hour)) // a client syncs to the drill
	f.sweep.Advance(day)
	f.run(drill)
	if n := f.left(uploaded); n != 0 {
		t.Fatalf("%d of 3 rowless blobs left after new chunk activity in the database", n)
	}
}

// A forward step of the wall clock (a board without a real-time clock that
// sets its time after the server started) can make a candidate look a day
// old in a process that has run for an hour. The runner's own uptime, by the
// monotonic clock, holds the delete back until it has run for the wait.
func TestRunOnceForwardClockStepDoesNotShortenTheWait(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	r := f.runner(f.st, f.blobs)
	uptime := time.Hour
	jobs.SetUptime(r, func() time.Duration { return uptime })
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day) // the wall clock jumps a day; the process ran an hour
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("orphan deleted by a process that has run for an hour")
	}
	if !strings.Contains(f.logs.String(), heldUptimeLog+" held=1 wait=24h0m0s") {
		t.Errorf("missing held-back log:\n%s", f.logs.String())
	}
	uptime = day
	f.sweep.Advance(day)
	f.run(r)
	if f.exists(orphan) {
		t.Fatal("orphan survived a sweep once the process had run for the wait")
	}
}

// slowTempSweep is a blob.FS whose first temp sweep takes a minute by the
// sweep clock, as a walk of a large blob directory does.
type slowTempSweep struct {
	*blob.FS
	once sync.Once
	slow func()
}

func (b *slowTempSweep) SweepTemp(ctx context.Context, olderThan time.Duration) (int, error) {
	b.once.Do(b.slow)
	return b.FS.SweepTemp(ctx, olderThan)
}

// A candidate's wait runs from the claim of the sweep that recorded it to
// the claim of the sweep that deletes it, and claims are a day apart: a slow
// temp sweep before the record does not push the delete to the day after.
func TestRunOnceOrphanWaitRunsFromClaimToClaim(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	claimed := f.sweep.Now()
	r := f.runner(f.st, &slowTempSweep{FS: f.blobs, slow: func() { f.sweep.Advance(time.Minute) }})
	f.run(r)
	if c := f.candidates(f.st, orphan)[orphan]; !c.FirstSeen.Equal(claimed) {
		t.Fatalf("candidate first seen %v, want the sweep's claim at %v", c.FirstSeen, claimed)
	}
	f.synced(f.st)
	f.sweep.Advance(day - time.Minute) // exactly a day after the first claim
	f.run(r)
	if f.exists(orphan) {
		t.Fatal("orphan survived the sweep claimed a day after the one that found it")
	}
}

// staleTemp writes a blob temp file old enough for the temp sweep and
// returns its path.
func (f *orphanFixture) staleTemp() string {
	f.t.Helper()
	f.next++
	path := filepath.Join(f.root, fmt.Sprintf(".tmp-%d", f.next))
	if err := os.WriteFile(path, []byte("junk"), 0o600); err != nil {
		f.t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(path, old, old); err != nil {
		f.t.Fatal(err)
	}
	return path
}

// obsync admin maintenance run builds a one-off runner. Each of its passes
// removes stale temp files, but it neither claims the server's daily sweep
// nor touches orphan candidates, so running it from cron does not keep the
// server from reclaiming orphans.
func TestRunPassOnDemandOnlySweepsTempFiles(t *testing.T) {
	ctx := context.Background()
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	onDemand := func() {
		t.Helper()
		r := jobs.New(f.st, f.blobs, jobs.Config{Interval: time.Hour, Retention: config.Retention{TrashDays: 30},
			GCGrace: orphanGrace, ChunkBlobKey: syncsvc.IsBlobKey}, f.clk.Now, discard())
		jobs.SetSweepClock(r, f.sweep.Now)
		jobs.SetUptime(r, func() time.Duration { return 365 * day })
		stale := f.staleTemp()
		if _, err := r.RunPass(ctx); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(stale); !os.IsNotExist(err) {
			t.Fatalf("stale temp file survived a pass on demand (err=%v)", err)
		}
	}
	onDemand()
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("a pass on demand recorded %d candidates", n)
	}

	server := f.runner(f.st, f.blobs)
	f.run(server)
	c, ok := f.candidates(f.st, orphan)[orphan]
	if !ok {
		t.Fatal("the server did not sweep after a pass on demand: the pass claimed its day")
	}
	f.synced(f.st)

	f.sweep.Advance(day - time.Hour)
	onDemand() // cron, the next day
	onDemand()
	if got, ok := f.candidates(f.st, orphan)[orphan]; !ok || got != c {
		t.Fatalf("candidate = %+v (recorded %v) after passes on demand, want %+v", got, ok, c)
	}
	f.sweep.Advance(time.Hour)
	f.run(server)
	if f.exists(orphan) {
		t.Fatal("the server did not delete its orphan after passes on demand")
	}
}

// One sweep deletes at most the cap and says so at WARN; the rest wait for
// the next sweep.
func TestRunOnceCapsOrphanDeletesPerSweep(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphans := f.orphans(5)
	r := f.runner(f.st, f.blobs)
	jobs.SetMaxOrphanDeletes(r, 3)
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(r)
	if n := f.left(orphans); n != 2 {
		t.Fatalf("%d orphans left after a capped sweep, want 2", n)
	}
	if !strings.Contains(f.logs.String(), `level=WARN msg="deleted orphaned blobs" removed=3 capped=true`) {
		t.Errorf("missing capped warning:\n%s", f.logs.String())
	}
	f.wantOrphanMetric(3)
	f.sweep.Advance(day)
	f.run(r)
	if n := f.left(orphans); n != 0 {
		t.Fatalf("%d orphans left after the next sweep, want 0", n)
	}
	f.wantOrphanMetric(5)
}

// The candidates table is bounded: a sweep records no more than the cap
// and says so at WARN.
func TestRunOnceCapsOrphanCandidates(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	f.orphans(5)
	r := f.runner(f.st, f.blobs)
	jobs.SetMaxOrphanCandidates(r, 2)
	f.run(r)
	if n := f.countCandidates(f.st); n != 2 {
		t.Fatalf("%d candidates recorded, want the cap of 2", n)
	}
	if !strings.Contains(f.logs.String(), `level=WARN msg="orphaned blob candidates not recorded: the table is full" max=2`) {
		t.Errorf("missing warning:\n%s", f.logs.String())
	}
}

// Keys are checked in batches; the batch that fills up during the walk and
// the last, partial one are both handled.
func TestRunOnceOrphanSweepBatches(t *testing.T) {
	for _, n := range []int{jobs.OrphanBatch - 1, jobs.OrphanBatch} {
		t.Run(fmt.Sprint(n+1, " keys"), func(t *testing.T) {
			f := newOrphanFixture(t)
			anchor := f.anchor()
			orphans := f.orphans(n) // with the anchor, n+1 keys
			r := f.runner(f.st, f.blobs)
			f.run(r)
			if got := f.countCandidates(f.st); got != n {
				t.Fatalf("%d candidates recorded, want %d", got, n)
			}
			f.synced(f.st)
			f.sweep.Advance(day)
			f.run(r)
			if left := f.left(orphans); left != 0 {
				t.Fatalf("%d of %d orphans left", left, n)
			}
			if !f.exists(anchor) {
				t.Fatal("blob with a row deleted")
			}
			if !strings.Contains(f.logs.String(), fmt.Sprintf(`level=WARN msg="deleted orphaned blobs" removed=%d capped=false`, n)) {
				t.Errorf("missing warning about many deletes:\n%s", f.logs.String())
			}
		})
	}
}

// failingStore fails BlobKeysExist from its failFrom-th call on (counting
// from 1); 0 never fails.
type failingStore struct {
	*store.Store
	mu       sync.Mutex
	calls    int
	failFrom int
}

func (s *failingStore) BlobKeysExist(ctx context.Context, keys []string) (map[string]bool, error) {
	s.mu.Lock()
	s.calls++
	fail := s.failFrom > 0 && s.calls >= s.failFrom
	s.mu.Unlock()
	if fail {
		return nil, errors.New("database is locked")
	}
	return s.Store.BlobKeysExist(ctx, keys)
}

// When the rows cannot be looked up, nothing is deleted: not when the
// batch's first check fails, and not when the re-check before the delete
// does.
func TestRunOnceOrphanLookupErrorDeletesNothing(t *testing.T) {
	for _, check := range []struct {
		name  string
		which int // the call of the deleting sweep that fails
	}{{"first check", 1}, {"re-check", 2}} {
		t.Run(check.name, func(t *testing.T) {
			f := newOrphanFixture(t)
			f.anchor()
			orphans := f.orphans(3)
			fs := &failingStore{Store: f.st}
			r := f.runner(fs, f.blobs)
			f.run(r)
			f.synced(f.st)
			fs.failFrom = fs.calls + check.which
			f.sweep.Advance(day)
			f.run(r)
			if n := f.left(orphans); n != 3 {
				t.Fatalf("%d orphans deleted although the row lookup failed", 3-n)
			}
			if !strings.Contains(f.logs.String(), `level=WARN msg="sweep orphaned blobs" err=`) {
				t.Errorf("missing warning:\n%s", f.logs.String())
			}
		})
	}
}

// stopAfterDelete is a blob.FS that runs stop after its first successful
// Delete, with the context the sweep deletes under. Its deletes ignore that
// context, like a store that does not check it, so only the sweep's own
// check can stop them.
type stopAfterDelete struct {
	*blob.FS
	once sync.Once
	stop func(ctx context.Context)
}

func (b *stopAfterDelete) Delete(ctx context.Context, key string) error {
	if err := b.FS.Delete(context.WithoutCancel(ctx), key); err != nil {
		return err
	}
	b.once.Do(func() { b.stop(ctx) })
	return nil
}

// losableLease is a store whose lease renewals fail once lost is set, as
// when another process took the lease after this one's ran out.
type losableLease struct {
	*store.Store
	lost atomic.Bool
}

func (s *losableLease) AcquireLease(ctx context.Context, name, holder string, ttl time.Duration) (bool, error) {
	if s.lost.Load() {
		return false, nil
	}
	return s.Store.AcquireLease(ctx, name, holder, ttl)
}

// A sweep that loses its lease (or whose server stops) mid-way deletes
// nothing more.
func TestRunOnceOrphanSweepStopsWithItsContext(t *testing.T) {
	for _, tc := range []struct {
		name string
		stop func(t *testing.T, st *losableLease, cancel context.CancelFunc) func(context.Context)
	}{
		{"lease lost", func(t *testing.T, st *losableLease, _ context.CancelFunc) func(context.Context) {
			return func(ctx context.Context) {
				st.lost.Store(true)
				select { // the pass's next renewal fails and cancels ctx
				case <-ctx.Done():
				case <-time.After(5 * time.Second):
					t.Error("the pass did not notice it lost the lease")
				}
			}
		}},
		{"cancelled", func(_ *testing.T, _ *losableLease, cancel context.CancelFunc) func(context.Context) {
			return func(context.Context) { cancel() }
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newOrphanFixture(t)
			f.anchor()
			orphans := f.orphans(3)
			st := &losableLease{Store: f.st}
			r := f.runner(st, f.blobs)
			jobs.SetLeaseRenew(r, time.Millisecond)
			f.run(r)
			f.synced(f.st)
			f.sweep.Advance(day)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			jobs.SetBlobs(r, &stopAfterDelete{FS: f.blobs, stop: tc.stop(t, st, cancel)})
			_ = r.RunOnce(ctx)
			if n := f.left(orphans); n != 2 {
				t.Fatalf("%d orphans left, want 2: the sweep went on deleting after its context ended", n)
			}
		})
	}
}

// An empty chunks table next to a populated blob directory looks like a
// database that does not belong to these blobs (a wrong database_url, say),
// not like every blob being orphaned: the sweep does not even record them.
func TestRunOnceSkipsOrphanSweepWithoutChunkRows(t *testing.T) {
	f := newOrphanFixture(t)
	orphan := f.blob(orphanGrace + time.Hour)
	r := f.runner(f.st, f.blobs)
	f.run(r)
	f.sweep.Advance(day)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("blob deleted although the database has no chunks")
	}
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("%d candidates recorded, want none", n)
	}
	if !strings.Contains(f.logs.String(), `level=WARN msg="skipped the orphaned blob sweep: the database has no chunks"`) {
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
		f.write(k, 30*day)
	}
	r := f.runner(f.st, f.blobs)
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(r)
	if n := f.left(others); n != len(others) {
		t.Fatalf("%d other files deleted", len(others)-n)
	}
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("%d candidates recorded, want none", n)
	}
}

// Without a key predicate the runner cannot tell chunk blobs from other
// files, so it does not sweep.
func TestRunOnceWithoutChunkBlobKeyDoesNotSweepOrphans(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	r := jobs.New(f.st, f.blobs, jobs.Config{Interval: time.Hour, Retention: config.Retention{TrashDays: 30}, GCGrace: orphanGrace,
		LongRunning: true}, f.clk.Now, discard())
	jobs.SetSweepClock(r, f.sweep.Now)
	jobs.SetUptime(r, func() time.Duration { return 365 * day })
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("orphan deleted without a ChunkBlobKey predicate")
	}
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("%d candidates recorded, want none", n)
	}
}

func TestRunOnceWithoutLeaseKeepsOrphans(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	if ok, _ := f.st.AcquireLease(context.Background(), jobs.LeaseName, "other", 72*time.Hour); !ok {
		t.Fatal("setup: lease not taken")
	}
	r := f.runner(f.st, f.blobs)
	f.run(r)
	f.synced(f.st)
	f.sweep.Advance(day)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("orphan deleted without the lease")
	}
	if n := f.countCandidates(f.st); n != 0 {
		t.Fatalf("%d candidates recorded without the lease", n)
	}
}

// A pass as of a later time moves retention and chunk GC on, but neither
// sweeps early nor ages candidates: the sweep keeps the real clock. (Only
// obsync admin maintenance run takes --as-of, and it does not sweep orphans
// at all; this guards the server's runner should its pass clock ever differ.)
func TestRunOnceAsOfLaterDoesNotHurryTheSweep(t *testing.T) {
	f := newOrphanFixture(t)
	f.anchor()
	orphan := f.blob(orphanGrace + time.Hour)
	asOf := f.clk.Now()
	r := jobs.New(f.st, f.blobs, jobs.Config{Interval: time.Hour, Retention: config.Retention{TrashDays: 30},
		GCGrace: orphanGrace, ChunkBlobKey: syncsvc.IsBlobKey, LongRunning: true}, func() time.Time { return asOf }, discard())
	jobs.SetSweepClock(r, f.sweep.Now)
	jobs.SetUptime(r, func() time.Duration { return 365 * day })
	f.run(r)
	f.synced(f.st)
	asOf = asOf.Add(365 * day)
	f.sweep.Advance(time.Hour)
	f.run(r)
	if !f.exists(orphan) {
		t.Fatal("a pass as of a year later deleted an orphan found an hour ago")
	}
	if c := f.candidates(f.st, orphan)[orphan]; !c.FirstSeen.Equal(f.sweep.Now().Add(-time.Hour)) {
		t.Fatalf("candidate first seen %v, want %v", c.FirstSeen, f.sweep.Now().Add(-time.Hour))
	}
}

// chunkIDOf derives a chunk id from a fixture key; keys differ in their last
// 16 characters.
func chunkIDOf(key string) []byte {
	id := make([]byte, 32)
	copy(id, key[len(key)-16:])
	return id
}
