package store_test

import (
	"bytes"
	"encoding/hex"
	"strings"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

const day = 24 * time.Hour

// historyCutoff is the cutoff the runner passes for 30 days of history.
func historyCutoff(f fixture) int64 { return f.clk.Now().Add(-30 * day).UnixMilli() }

func deleteFile(t *testing.T, f fixture, file, base []byte) store.Version {
	t.Helper()
	tomb := storetest.NewVersion(f.vault.ID, file, base)
	tomb.Deleted = true
	return storetest.MustCommit(t, f.st, tomb)
}

func TestPruneHistoryByAgeKeepsHeads(t *testing.T) {
	f := newFixture(t)
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	lone := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(2), nil))
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), v1.VersionID, storetest.ChunkID(2)))
	f.clk.Advance(31 * day)

	stats, err := f.st.Prune(ctx, store.PrunePolicy{HistoryCutoffMs: historyCutoff(f)})
	if err != nil || stats.VersionsDeleted != 1 {
		t.Fatalf("stats = %+v, err %v", stats, err)
	}
	if hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(1)); len(hist) != 1 {
		t.Fatalf("file 1 history = %d versions", len(hist))
	}
	if hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(2)); len(hist) != 1 || hist[0].Seq != lone.Seq {
		t.Fatalf("an old head was pruned: %+v", hist)
	}
}

// A version's age counts from when it was superseded, not from when it was
// written: an edit after a long quiet spell keeps the previous version for
// the whole history period.
func TestPruneHistoryAgeCountsFromSupersession(t *testing.T) {
	f := newFixture(t)
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	f.clk.Advance(100 * day)
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), v1.VersionID, storetest.ChunkID(2)))

	for _, wait := range []time.Duration{0, 29 * day} {
		f.clk.Advance(wait)
		if stats, err := f.st.Prune(ctx, store.PrunePolicy{HistoryCutoffMs: historyCutoff(f)}); err != nil || stats.VersionsDeleted != 0 {
			t.Fatalf("after %v: stats = %+v, err %v; the previous version was superseded too recently", wait, stats, err)
		}
	}
	f.clk.Advance(2 * day)
	if stats, err := f.st.Prune(ctx, store.PrunePolicy{HistoryCutoffMs: historyCutoff(f)}); err != nil || stats.VersionsDeleted != 1 {
		t.Fatalf("31 days after the edit: stats = %+v, err %v", stats, err)
	}
}

// A file that sat unchanged for 100 days and is deleted today must still be
// restorable from the trash, however old its last content version is.
func TestPruneKeepsRestorableVersionOfDeletedFile(t *testing.T) {
	f := newFixture(t)
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	f.clk.Advance(100 * day)
	deleteFile(t, f, storetest.FileID(1), v1.VersionID)

	// Long after the history period but with the trash period not over,
	// only trash purge may remove the restorable version.
	for _, wait := range []time.Duration{0, 60 * day} {
		f.clk.Advance(wait)
		stats, err := f.st.Prune(ctx, store.PrunePolicy{HistoryCutoffMs: historyCutoff(f), MaxVersions: 1})
		if err != nil || stats.VersionsDeleted != 0 {
			t.Fatalf("after %v: stats = %+v, err %v", wait, stats, err)
		}
		hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(1))
		if len(hist) != 2 || !bytes.Equal(hist[1].VersionID, v1.VersionID) || len(hist[1].ChunkIDs) != 1 {
			t.Fatalf("after %v: history = %+v", wait, hist)
		}
		if trash, _ := f.st.Trash(ctx, f.vault.ID); len(trash) != 1 {
			t.Fatalf("after %v: trash = %+v", wait, trash)
		}
	}
}

// With history_max_versions = 1 the tombstone must not use up the only slot.
func TestPruneMaxVersionsIgnoresTombstoneHead(t *testing.T) {
	f := newFixture(t)
	var base []byte
	var last store.Version
	for i := 0; i < 3; i++ {
		last = storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), base))
		base = last.VersionID
	}
	deleteFile(t, f, storetest.FileID(1), base)

	stats, err := f.st.Prune(ctx, store.PrunePolicy{MaxVersions: 1})
	if err != nil || stats.VersionsDeleted != 2 {
		t.Fatalf("stats = %+v, err %v", stats, err)
	}
	hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(1))
	if len(hist) != 2 || !hist[0].Deleted || !bytes.Equal(hist[1].VersionID, last.VersionID) {
		t.Fatalf("history = %+v, want the tombstone and the last content version", hist)
	}
}

func TestPruneMaxVersions(t *testing.T) {
	f := newFixture(t)
	var base []byte
	for i := 0; i < 4; i++ {
		v := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), base))
		base = v.VersionID
	}
	stats, err := f.st.Prune(ctx, store.PrunePolicy{MaxVersions: 2})
	if err != nil || stats.VersionsDeleted != 2 {
		t.Fatalf("stats = %+v, err %v", stats, err)
	}
	hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(1))
	if len(hist) != 2 || hist[0].Seq != 4 || hist[1].Seq != 3 {
		t.Fatalf("history = %+v", hist)
	}
}

func TestPruneZeroPolicyKeepsHistory(t *testing.T) {
	f := newFixture(t)
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil))
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), v1.VersionID))
	f.clk.Advance(1000 * day)
	if stats, err := f.st.Prune(ctx, store.PrunePolicy{}); err != nil || stats != (store.PruneStats{}) {
		t.Fatalf("stats = %+v, err %v", stats, err)
	}
}

func TestPurgeTrash(t *testing.T) {
	f := newFixture(t)
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	tomb := deleteFile(t, f, storetest.FileID(1), v1.VersionID)
	trashCutoff := func() int64 { return f.clk.Now().Add(-30 * day).UnixMilli() }

	f.clk.Advance(10 * day)
	stats, _ := f.st.Prune(ctx, store.PrunePolicy{TrashCutoffMs: trashCutoff()})
	if stats.FilesPurged != 0 {
		t.Fatal("purged before the trash period ended")
	}

	f.clk.Advance(21 * day)
	stats, err := f.st.Prune(ctx, store.PrunePolicy{TrashCutoffMs: trashCutoff()})
	if err != nil || stats.FilesPurged != 1 || stats.VersionsDeleted != 0 {
		t.Fatalf("stats = %+v, err %v", stats, err)
	}
	expectTombstoneKept(t, f, tomb)
	// Nothing is left to restore, so the file leaves the trash.
	if trash, _ := f.st.Trash(ctx, f.vault.ID); len(trash) != 0 {
		t.Fatalf("trash = %+v", trash)
	}
	// Its chunk is no longer referenced.
	if dead, _ := f.st.DeadChunks(ctx, f.clk.Now().UnixMilli(), 10); len(dead) != 4 {
		t.Fatalf("dead chunks = %d, want 4", len(dead))
	}
	// A purged file is not purged again.
	f.clk.Advance(day)
	if stats, _ := f.st.Prune(ctx, store.PrunePolicy{TrashCutoffMs: trashCutoff()}); stats.FilesPurged != 0 {
		t.Fatalf("stats = %+v", stats)
	}
	expectRecreateOverTombstone(t, f, tomb)
}

// expectTombstoneKept checks that a purge left the tombstone as the head, so a
// device that was offline for the whole trash period still learns about the
// deletion.
func expectTombstoneKept(t *testing.T, f fixture, tomb store.Version) {
	t.Helper()
	heads, _ := f.st.Heads(ctx, f.vault.ID, nil, 10)
	if len(heads) != 1 || !heads[0].Deleted || !bytes.Equal(heads[0].VersionID, tomb.VersionID) {
		t.Fatalf("heads = %+v", heads)
	}
	changes, _ := f.st.Changes(ctx, f.vault.ID, 0, 10)
	if len(changes) != 1 || !bytes.Equal(changes[0].VersionID, tomb.VersionID) {
		t.Fatalf("changes = %+v", changes)
	}
	hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(1))
	if len(hist) != 1 || !hist[0].Deleted {
		t.Fatalf("history = %+v", hist)
	}
}

// expectRecreateOverTombstone checks that the path can be created again on top
// of the tombstone.
func expectRecreateOverTombstone(t *testing.T, f fixture, tomb store.Version) {
	t.Helper()
	out, _ := f.st.Commit(ctx, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil))
	if out.Reason != store.CommitConflict || !bytes.Equal(out.HeadVersionID, tomb.VersionID) {
		t.Fatalf("create without base = %+v, want a conflict naming the tombstone", out)
	}
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), tomb.VersionID, storetest.ChunkID(2)))
	if heads, _ := f.st.Heads(ctx, f.vault.ID, nil, 10); len(heads) != 1 || heads[0].Deleted {
		t.Fatalf("heads after re-create = %+v", heads)
	}
}

// One Prune call does all of its work: every expired trash entry is purged,
// and history and max-versions pruning still run after the trash purge.
func TestPruneDoesTrashHistoryAndMaxVersionsInOneCall(t *testing.T) {
	f := newFixture(t)
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil))
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), v1.VersionID))
	for _, file := range [][]byte{storetest.FileID(2), storetest.FileID(3)} {
		v := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, file, nil))
		deleteFile(t, f, file, v.VersionID)
	}
	f.clk.Advance(31 * day)
	var base []byte
	for i := 0; i < 3; i++ {
		base = storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(4), base)).VersionID
	}

	cutoff := f.clk.Now().Add(-30 * day).UnixMilli()
	stats, err := f.st.Prune(ctx, store.PrunePolicy{TrashCutoffMs: cutoff, HistoryCutoffMs: cutoff, MaxVersions: 2})
	if err != nil {
		t.Fatal(err)
	}
	// Files 2 and 3 purged; file 1's old version (history) and file 4's oldest
	// (max versions) deleted.
	if want := (store.PruneStats{FilesPurged: 2, VersionsDeleted: 2}); stats != want {
		t.Fatalf("stats = %+v, want %+v", stats, want)
	}
	for file, want := range map[byte]int{1: 1, 2: 1, 3: 1, 4: 2} {
		if hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(file)); len(hist) != want {
			t.Errorf("file %d: %d versions left, want %d", file, len(hist), want)
		}
	}
}

// restoreOtherFiles is a trigger that, when purgeTrash locks a file (a no-op
// update of its head), points every other file's head back at its newest
// content version: a restore committed by a device after the trash scan but
// before that file's purge.
const restoreOtherFiles = `CREATE TRIGGER restore_other_files AFTER UPDATE OF head_version_id ON files
WHEN NEW.head_version_id = OLD.head_version_id
BEGIN
  UPDATE files SET head_version_id = (SELECT v.version_id FROM versions v
    WHERE v.vault_id = files.vault_id AND v.file_id = files.file_id AND v.deleted = 0 ORDER BY v.seq DESC LIMIT 1)
  WHERE vault_id = NEW.vault_id AND file_id != NEW.file_id;
END`

// A file restored after the trash scan found it is not purged: its history
// stays, while the file purged first loses its content version.
func TestPurgeTrashSkipsAFileRestoredSinceTheScan(t *testing.T) {
	f := newFixture(t)
	for _, b := range []byte{1, 2} {
		v := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(b), nil, storetest.ChunkID(b)))
		deleteFile(t, f, storetest.FileID(b), v.VersionID)
	}
	f.clk.Advance(31 * day)
	store.ExecSQL(t, f.st, restoreOtherFiles)

	stats, err := f.st.Prune(ctx, store.PrunePolicy{TrashCutoffMs: historyCutoff(f)})
	if err != nil || stats.FilesPurged != 1 {
		t.Fatalf("stats = %+v, err %v; want one file purged", stats, err)
	}
	heads, _ := f.st.Heads(ctx, f.vault.ID, nil, 10)
	if len(heads) != 2 || heads[0].Deleted == heads[1].Deleted {
		t.Fatalf("heads = %+v, want one tombstone and one restored file", heads)
	}
	for _, h := range heads {
		want := 2 // the restored file keeps its content version and tombstone
		if h.Deleted {
			want = 1 // the purged file keeps only its tombstone
		}
		if hist, _ := f.st.History(ctx, f.vault.ID, h.FileID); len(hist) != want {
			t.Errorf("file %x: %d versions, want %d", h.FileID[:1], len(hist), want)
		}
	}
}

func TestDeadChunks(t *testing.T) {
	f := newFixture(t) // seeds chunks 1-4 at the fixture's start time
	start := f.clk.Now().UnixMilli()
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))

	if dead, _ := f.st.DeadChunks(ctx, start, 10); len(dead) != 0 {
		t.Fatalf("chunks inside the grace period reported dead: %+v", dead)
	}
	dead, err := f.st.DeadChunks(ctx, start+1, 10)
	if err != nil || len(dead) != 3 {
		t.Fatalf("dead = %+v, err %v (want chunks 2-4; chunk 1 is referenced)", dead, err)
	}
	before, _ := f.st.UsageBytes(ctx, f.vault.OwnerID)
	expectDeleteDeadChunk(t, f, dead[0], start+1, true, "delete")
	if after, _ := f.st.UsageBytes(ctx, f.vault.OwnerID); after != before-dead[0].Size {
		t.Fatalf("usage %d → %d", before, after)
	}
	expectDeleteDeadChunk(t, f, dead[0], start+1, false, "second delete")
	// Touching a chunk (an exists-check before commit) rescues it.
	f.clk.Advance(time.Minute)
	succeeds(t)(f.st.TouchChunks(ctx, f.vault.ID, [][]byte{dead[1].ChunkID}))
	expectDeleteDeadChunk(t, f, dead[1], start+1, false, "delete of a just-touched chunk")
}

// expectDeleteDeadChunk fails unless DeleteDeadChunk returns want and no error.
func expectDeleteDeadChunk(t *testing.T, f fixture, c store.DeadChunk, cutoff int64, want bool, what string) {
	t.Helper()
	if ok, err := f.st.DeleteDeadChunk(ctx, c, cutoff); err != nil || ok != want {
		t.Fatalf("%s ok=%v err=%v, want %v and no error", what, ok, err, want)
	}
}

func TestAcquireLease(t *testing.T) {
	st, clk := storetest.New(t)
	if ok, err := st.AcquireLease(ctx, "maintenance", "a", time.Minute); err != nil || !ok {
		t.Fatalf("a: ok=%v err=%v", ok, err)
	}
	if ok, _ := st.AcquireLease(ctx, "maintenance", "b", time.Minute); ok {
		t.Fatal("b took a live lease")
	}
	if ok, _ := st.AcquireLease(ctx, "maintenance", "a", time.Minute); !ok {
		t.Fatal("a could not renew")
	}
	clk.Advance(2 * time.Minute)
	if ok, _ := st.AcquireLease(ctx, "maintenance", "b", time.Minute); !ok {
		t.Fatal("b could not take an expired lease")
	}
}

func TestReleaseLease(t *testing.T) {
	st, _ := storetest.New(t)
	if ok, _ := st.AcquireLease(ctx, "maintenance", "a", time.Hour); !ok {
		t.Fatal("a could not take the lease")
	}
	if err := st.ReleaseLease(ctx, "maintenance", "b"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := st.AcquireLease(ctx, "maintenance", "b", time.Hour); ok {
		t.Fatal("b released a lease it does not hold")
	}
	if err := st.ReleaseLease(ctx, "maintenance", "a"); err != nil {
		t.Fatal(err)
	}
	if ok, _ := st.AcquireLease(ctx, "maintenance", "b", time.Hour); !ok {
		t.Fatal("b could not take a released lease")
	}
}

func TestLeaseExpiry(t *testing.T) {
	st, clk := storetest.New(t)
	if _, held, err := st.LeaseExpiry(ctx, "maintenance"); err != nil || held {
		t.Fatalf("free lease: held=%v err=%v", held, err)
	}
	if ok, _ := st.AcquireLease(ctx, "maintenance", "a", 10*time.Minute); !ok {
		t.Fatal("a could not take the lease")
	}
	until, held, err := st.LeaseExpiry(ctx, "maintenance")
	if err != nil || !held || !until.Equal(clk.Now().Add(10*time.Minute)) {
		t.Fatalf("held lease: until=%v held=%v err=%v, want held until %v", until, held, err, clk.Now().Add(10*time.Minute))
	}
	clk.Advance(11 * time.Minute)
	if _, held, err := st.LeaseExpiry(ctx, "maintenance"); err != nil || held {
		t.Fatalf("expired lease: held=%v err=%v", held, err)
	}
}

// seedSizedChunks seeds perVault chunks in each vault: 1 byte each in the
// first vault, 2 in the second.
func seedSizedChunks(t *testing.T, st *store.Store, vaults []store.Vault, perVault int) {
	t.Helper()
	for vi, v := range vaults {
		for i := 0; i < perVault; i++ {
			id := make([]byte, 32)
			id[0], id[1] = byte(i>>8), byte(i)
			storetest.SeedChunk(t, st, v.ID, id, int64(vi+1))
		}
	}
}

// freedByVault sums the sizes of the deleted chunks per vault and fails if the
// rescued chunk is among them.
func freedByVault(t *testing.T, deleted []store.DeadChunk, rescued store.DeadChunk) map[string]int64 {
	t.Helper()
	freed := map[string]int64{}
	for _, c := range deleted {
		if c.VaultID == rescued.VaultID && bytes.Equal(c.ChunkID, rescued.ChunkID) {
			t.Fatal("the re-touched chunk was deleted")
		}
		freed[c.VaultID] += c.Size
	}
	return freed
}

// vaultBytesUsed returns the used bytes of each vault, by vault ID.
func vaultBytesUsed(st *store.Store, userID string, vaults []store.Vault) map[string]int64 {
	used := map[string]int64{}
	for _, v := range vaults {
		got, _ := st.VaultForMember(ctx, v.ID, userID)
		used[v.ID] = got.BytesUsed
	}
	return used
}

// DeleteDeadChunks removes a whole batch in one transaction with the same
// per-row liveness check as DeleteDeadChunk, and reduces each vault's usage
// by what was actually deleted there.
func TestDeleteDeadChunksBatch(t *testing.T) {
	st, clk := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	vaults := []store.Vault{storetest.SeedVault(t, st, u.ID), storetest.SeedVault(t, st, u.ID)}
	const perVault = 300
	seedSizedChunks(t, st, vaults, perVault)
	cutoff := clk.Now().UnixMilli() + 1
	dead, err := st.DeadChunks(ctx, cutoff, 1000)
	if err != nil || len(dead) != 2*perVault {
		t.Fatalf("dead = %d, err %v", len(dead), err)
	}
	// One chunk is touched again (an exists-check) between listing and deleting.
	clk.Advance(time.Minute)
	rescued := dead[0]
	succeeds(t)(st.TouchChunks(ctx, rescued.VaultID, [][]byte{rescued.ChunkID}))
	before := vaultBytesUsed(st, u.ID, vaults)

	deleted, err := st.DeleteDeadChunks(ctx, dead, cutoff)
	if err != nil {
		t.Fatal(err)
	}
	if len(deleted) != len(dead)-1 {
		t.Fatalf("deleted %d of %d, want all but the re-touched one", len(deleted), len(dead))
	}
	freed := freedByVault(t, deleted, rescued)
	after := vaultBytesUsed(st, u.ID, vaults)
	for _, v := range vaults {
		if after[v.ID] != before[v.ID]-freed[v.ID] {
			t.Errorf("vault %s usage %d, want %d", v.ID, after[v.ID], before[v.ID]-freed[v.ID])
		}
	}
	if left, _ := st.DeadChunks(ctx, cutoff, 1000); len(left) != 0 {
		t.Fatalf("%d dead chunks left", len(left))
	}
	if again, err := st.DeleteDeadChunks(ctx, dead, cutoff); err != nil || len(again) != 0 {
		t.Fatalf("second delete = %d, err %v; want none", len(again), err)
	}
}

func TestBlobKeysExist(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	v := storetest.SeedVault(t, st, u.ID)
	if got, err := st.BlobKeysExist(ctx, nil); err != nil || len(got) != 0 {
		t.Fatalf("no keys: %v, err %v", got, err)
	}
	// More keys than one query takes, with a known one in each batch.
	var keys []string
	want := map[string]bool{}
	for i := 0; i < 1200; i++ {
		id := make([]byte, 32)
		id[0], id[1] = byte(i>>8), byte(i)
		key := "test/" + hex.EncodeToString(id)
		keys = append(keys, key)
		if i%400 == 7 {
			storetest.SeedChunk(t, st, v.ID, id, 1)
			want[key] = true
		}
	}
	keys = append(keys, keys[7]) // a duplicate key is fine
	got, err := st.BlobKeysExist(ctx, keys)
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != len(want) {
		t.Fatalf("found %d keys, want %d: %v", len(got), len(want), got)
	}
	for k := range want {
		if !got[k] {
			t.Errorf("key %s not found", k)
		}
	}
}

// The orphan sweep checks every blob in the tree, so the lookup by blob key
// must use an index rather than scan chunks once per batch.
func TestBlobKeyLookupUsesIndex(t *testing.T) {
	st, _ := storetest.New(t)
	plan := store.QueryPlan(t, st, `SELECT blob_key FROM chunks WHERE blob_key IN (?, ?)`, "a", "b")
	if !strings.Contains(plan, "chunks_blob_key") {
		t.Fatalf("query plan does not use chunks_blob_key:\n%s", plan)
	}
}

func TestHasChunks(t *testing.T) {
	st, _ := storetest.New(t)
	if has, err := st.HasChunks(ctx); err != nil || has {
		t.Fatalf("empty store: has=%v err=%v", has, err)
	}
	u := storetest.SeedUser(t, st, "alice")
	v := storetest.SeedVault(t, st, u.ID)
	storetest.SeedChunk(t, st, v.ID, storetest.ChunkID(1), 1)
	if has, err := st.HasChunks(ctx); err != nil || !has {
		t.Fatalf("one chunk: has=%v err=%v", has, err)
	}
}

// LastChunkActivity is the latest upload or touch of any chunk.
func TestLastChunkActivity(t *testing.T) {
	st, clk := storetest.New(t)
	if at, ok, err := st.LastChunkActivity(ctx); err != nil || ok {
		t.Fatalf("empty store: at=%v ok=%v err=%v", at, ok, err)
	}
	u := storetest.SeedUser(t, st, "alice")
	v := storetest.SeedVault(t, st, u.ID)
	want := func(at time.Time) {
		t.Helper()
		got, ok, err := st.LastChunkActivity(ctx)
		if err != nil || !ok || !got.Equal(at) {
			t.Fatalf("LastChunkActivity = %v, %v, %v; want %v", got, ok, err, at)
		}
	}
	storetest.SeedChunk(t, st, v.ID, storetest.ChunkID(1), 1)
	want(clk.Now())
	clk.Advance(time.Hour)
	storetest.SeedChunk(t, st, v.ID, storetest.ChunkID(2), 1)
	want(clk.Now())
	clk.Advance(time.Hour)
	if _, err := st.TouchChunks(ctx, v.ID, [][]byte{storetest.ChunkID(1)}); err != nil {
		t.Fatal(err)
	}
	want(clk.Now())
}

// The orphan sweep reads the latest chunk activity once per sweep; it must
// come from the touched_at index, not a scan of chunks.
func TestLastChunkActivityUsesIndex(t *testing.T) {
	st, _ := storetest.New(t)
	plan := store.QueryPlan(t, st, store.LastChunkActivityQuery)
	if !strings.Contains(plan, "chunks_touched") {
		t.Fatalf("query plan does not use chunks_touched:\n%s", plan)
	}
}
