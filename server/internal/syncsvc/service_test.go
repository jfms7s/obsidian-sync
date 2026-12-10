package syncsvc_test

import (
	"bytes"
	"context"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/apperr"
	"github.com/jfms7s/obsidian-sync/server/internal/blob"
	"github.com/jfms7s/obsidian-sync/server/internal/bus"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
	"github.com/jfms7s/obsidian-sync/server/internal/syncsvc"
	"github.com/jfms7s/obsidian-sync/server/internal/vaultsvc"
)

var ctx = context.Background()

type fixture struct {
	svc     *syncsvc.Service
	limits  syncsvc.Limits
	st      *store.Store
	bus     *bus.Memory
	blobDir string
	user    store.User
	vault   store.Vault
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	st, _ := storetest.New(t)
	dir := t.TempDir()
	blobs, err := blob.NewFS(dir)
	if err != nil {
		t.Fatal(err)
	}
	b := bus.NewMemory()
	user := storetest.SeedUser(t, st, "alice")
	vault := storetest.SeedVault(t, st, user.ID)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	limits := syncsvc.Limits{MaxFileSizeBytes: 64 << 20}
	svc := syncsvc.New(st, vaultsvc.New(st, nil), blobs, b, limits, log)
	return &fixture{svc: svc, limits: limits, st: st, bus: b, blobDir: dir, user: user, vault: vault}
}

func (f *fixture) put(t *testing.T, id []byte, data string) {
	t.Helper()
	if err := f.svc.PutChunk(ctx, f.user.ID, f.vault.ID, id, bytes.NewReader([]byte(data)), int64(len(data))); err != nil {
		t.Fatalf("put chunk: %v", err)
	}
}

func (f *fixture) blobCount(t *testing.T) int {
	t.Helper()
	n := 0
	_ = filepath.WalkDir(f.blobDir, func(_ string, d fs.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			n++
		}
		return nil
	})
	return n
}

func version(file byte, base []byte, chunks ...[]byte) store.Version {
	return store.Version{FileID: storetest.FileID(file), VersionID: ids.Bytes(16), BaseVersionID: base, Epoch: 1,
		EncMeta: []byte("meta"), ChunkIDs: chunks, Size: int64(len(chunks))}
}

func TestPutAndOpenChunk(t *testing.T) {
	f := newFixture(t)
	f.put(t, storetest.ChunkID(1), "hello")
	exists, err := f.svc.ChunksExist(ctx, f.user.ID, f.vault.ID, [][]byte{storetest.ChunkID(1), storetest.ChunkID(2)})
	if err != nil || !exists[0] || exists[1] {
		t.Fatalf("exists = %v, err %v", exists, err)
	}
	rc, size, err := f.svc.OpenChunk(ctx, f.user.ID, f.vault.ID, storetest.ChunkID(1))
	if err != nil {
		t.Fatal(err)
	}
	if size != int64(len("hello")) {
		t.Fatalf("size = %d, want %d", size, len("hello"))
	}
	data, _ := io.ReadAll(rc)
	rc.Close()
	if string(data) != "hello" {
		t.Fatalf("data = %q", data)
	}
	if _, _, err := f.svc.OpenChunk(ctx, f.user.ID, f.vault.ID, storetest.ChunkID(2)); apperr.CodeOf(err) != apperr.NotFound {
		t.Fatalf("missing chunk err = %v", err)
	}
}

// A chunk row whose blob is gone is data loss: report NotFound to the client
// but log it at Error with the vault and blob key so an operator notices.
func TestOpenChunkMissingBlobLogsError(t *testing.T) {
	st, _ := storetest.New(t)
	blobs, err := blob.NewFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	user := storetest.SeedUser(t, st, "alice")
	vault := storetest.SeedVault(t, st, user.ID)
	var logs bytes.Buffer
	log := slog.New(slog.NewTextHandler(&logs, nil))
	svc := syncsvc.New(st, vaultsvc.New(st, nil), blobs, bus.NewMemory(), syncsvc.Limits{MaxFileSizeBytes: 64 << 20}, log)
	if _, err := st.InsertChunk(ctx, store.Chunk{VaultID: vault.ID, ChunkID: storetest.ChunkID(1), BlobKey: "gone/blob", Size: 5}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := svc.OpenChunk(ctx, user.ID, vault.ID, storetest.ChunkID(1)); apperr.CodeOf(err) != apperr.NotFound {
		t.Fatalf("err = %v, want NotFound", err)
	}
	out := logs.String()
	for _, want := range []string{"level=ERROR", "vault=" + vault.ID, "blob_key=gone/blob"} {
		if !strings.Contains(out, want) {
			t.Errorf("log %q does not contain %q", out, want)
		}
	}
}

func TestPutChunkTwiceStoresOnce(t *testing.T) {
	f := newFixture(t)
	f.put(t, storetest.ChunkID(1), "hello")
	f.put(t, storetest.ChunkID(1), "hello")
	if used, _ := f.st.UsageBytes(ctx, f.user.ID); used != 5 {
		t.Fatalf("usage = %d", used)
	}
	if n := f.blobCount(t); n != 1 {
		t.Fatalf("%d blobs on disk, want 1", n)
	}
}

// The orphaned-blob sweep relies on blob keys being unique per upload: a
// re-upload of a stored chunk writes no file and never rewrites an existing
// one, so a blob file with an old modification time can never be about to
// get a chunk row.
func TestPutChunkNeverReusesABlobKey(t *testing.T) {
	f := newFixture(t)
	f.put(t, storetest.ChunkID(1), "hello")
	key, _, err := f.st.ChunkBlob(ctx, f.vault.ID, storetest.ChunkID(1))
	if err != nil {
		t.Fatal(err)
	}
	if !syncsvc.IsBlobKey(key) {
		t.Fatalf("IsBlobKey(%q) = false for a key PutChunk wrote", key)
	}
	p := filepath.Join(f.blobDir, filepath.FromSlash(key))
	old := time.Now().Add(-48 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(p, old, old); err != nil {
		t.Fatal(err)
	}

	requireReuploadLeavesBlobAlone(t, f, key, p, old)

	f.put(t, storetest.ChunkID(2), "hello")
	other, _, err := f.st.ChunkBlob(ctx, f.vault.ID, storetest.ChunkID(2))
	if err != nil {
		t.Fatal(err)
	}
	if other == key || !syncsvc.IsBlobKey(other) {
		t.Fatalf("second chunk's key %q (first %q)", other, key)
	}
}

func requireReuploadLeavesBlobAlone(t *testing.T, f *fixture, key, path string, old time.Time) {
	t.Helper()
	f.put(t, storetest.ChunkID(1), "hello")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if !info.ModTime().Equal(old) {
		t.Fatalf("re-upload rewrote the stored blob (mtime %v, want %v)", info.ModTime(), old)
	}
	if again, _, _ := f.st.ChunkBlob(ctx, f.vault.ID, storetest.ChunkID(1)); again != key {
		t.Fatalf("blob key changed from %s to %s", key, again)
	}
	if n := f.blobCount(t); n != 1 {
		t.Fatalf("%d blobs on disk, want 1", n)
	}
}

func TestIsBlobKey(t *testing.T) {
	v := "0123456789abcdef0123456789abcdef" // a vault id
	h := "ab" + strings.Repeat("0", 30)
	for key, want := range map[string]bool{
		v + "/ab/" + h:                   true,
		v + "/cd/" + h:                   false, // directory is not the name's prefix
		"test/" + h:                      false,
		"backup/blobs/" + v + "/ab/" + h: false, // e.g. an export made inside the blob directory
		v + "/ab/" + h + "/x":            false,
		v[:31] + "/ab/" + h:              false,
		v + "/ab/" + h[:31]:              false,
		strings.ToUpper(v) + "/ab/" + h:  false,
		"":                               false,
	} {
		if got := syncsvc.IsBlobKey(key); got != want {
			t.Errorf("IsBlobKey(%q) = %v, want %v", key, got, want)
		}
	}
}

func TestPutChunkRejectsSizeMismatch(t *testing.T) {
	f := newFixture(t)
	for _, size := range []int64{10, 2} { // body shorter, then longer, than declared
		err := f.svc.PutChunk(ctx, f.user.ID, f.vault.ID, storetest.ChunkID(1), bytes.NewReader([]byte("hello")), size)
		if apperr.CodeOf(err) != apperr.Invalid {
			t.Fatalf("size %d: err = %v", size, err)
		}
	}
	if exists, _ := f.svc.ChunksExist(ctx, f.user.ID, f.vault.ID, [][]byte{storetest.ChunkID(1)}); exists[0] {
		t.Fatal("truncated chunk was recorded")
	}
	if used, _ := f.st.UsageBytes(ctx, f.user.ID); used != 0 {
		t.Fatalf("usage = %d", used)
	}
	if n := f.blobCount(t); n != 0 {
		t.Fatalf("%d blobs left on disk", n)
	}
}

func TestPutChunkLimits(t *testing.T) {
	f := newFixture(t)
	err := f.svc.PutChunk(ctx, f.user.ID, f.vault.ID, storetest.ChunkID(1), bytes.NewReader(nil), syncsvc.MaxChunkCipherBytes+1)
	if apperr.CodeOf(err) != apperr.TooLarge {
		t.Fatalf("oversized err = %v", err)
	}
	// A chunk of exactly the maximum is the largest the plugin sends.
	largest := bytes.Repeat([]byte{7}, syncsvc.MaxChunkCipherBytes)
	if err := f.svc.PutChunk(ctx, f.user.ID, f.vault.ID, storetest.ChunkID(2), bytes.NewReader(largest), int64(len(largest))); err != nil {
		t.Fatalf("chunk of exactly %d bytes: %v", syncsvc.MaxChunkCipherBytes, err)
	}
	err = f.svc.PutChunk(ctx, f.user.ID, f.vault.ID, storetest.ChunkID(3), bytes.NewReader(nil), 0)
	if apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("empty chunk err = %v", err)
	}
	if exists, _ := f.svc.ChunksExist(ctx, f.user.ID, f.vault.ID, [][]byte{storetest.ChunkID(3)}); exists[0] {
		t.Fatal("empty chunk was recorded")
	}
	err = f.svc.PutChunk(ctx, f.user.ID, f.vault.ID, []byte("short"), bytes.NewReader([]byte("x")), 1)
	if apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("bad id err = %v", err)
	}
}

func TestPutChunkEnforcesQuota(t *testing.T) {
	f := newFixture(t)
	small := store.User{ID: ids.New(), Username: "small", PasswordHash: "x", QuotaBytes: 8}
	if err := f.st.CreateUser(ctx, small); err != nil {
		t.Fatal(err)
	}
	v := storetest.SeedVault(t, f.st, small.ID)
	if err := f.svc.PutChunk(ctx, small.ID, v.ID, storetest.ChunkID(1), bytes.NewReader([]byte("12345")), 5); err != nil {
		t.Fatal(err)
	}
	err := f.svc.PutChunk(ctx, small.ID, v.ID, storetest.ChunkID(2), bytes.NewReader([]byte("12345")), 5)
	if apperr.CodeOf(err) != apperr.QuotaExceeded {
		t.Fatalf("err = %v", err)
	}
}

func TestNonMembersGetNotFound(t *testing.T) {
	f := newFixture(t)
	bob := storetest.SeedUser(t, f.st, "bob")
	if _, err := f.svc.ChunksExist(ctx, bob.ID, f.vault.ID, [][]byte{storetest.ChunkID(1)}); apperr.CodeOf(err) != apperr.VaultNotFound {
		t.Fatalf("exists err = %v", err)
	}
	if _, _, err := f.svc.Commit(ctx, bob.ID, "dev", f.vault.ID, []store.Version{version(1, nil)}); apperr.CodeOf(err) != apperr.VaultNotFound {
		t.Fatalf("commit err = %v", err)
	}
	if _, err := f.svc.Changes(ctx, f.user.ID, "not-a-vault-id", 0, 0); apperr.CodeOf(err) != apperr.VaultNotFound {
		t.Fatalf("malformed vault id err = %v", err)
	}
}

func TestCommitPublishesNotify(t *testing.T) {
	f := newFixture(t)
	ch, cancel := f.bus.Subscribe(f.vault.ID)
	defer cancel()
	f.put(t, storetest.ChunkID(1), "hello")
	results, vaultSeq, err := f.svc.Commit(ctx, f.user.ID, "dev-1", f.vault.ID, []store.Version{version(1, nil, storetest.ChunkID(1))})
	if err != nil || len(results) != 1 || results[0].Err != nil || results[0].Seq != 1 || vaultSeq != 1 {
		t.Fatalf("results = %+v, vaultSeq %d, err %v", results, vaultSeq, err)
	}
	select {
	case n := <-ch:
		if n.Seq != 1 {
			t.Fatalf("notify seq = %d", n.Seq)
		}
	case <-time.After(time.Second):
		t.Fatal("no notification")
	}
	changes, _ := f.svc.Changes(ctx, f.user.ID, f.vault.ID, 0, 0)
	if changes.Versions[0].DeviceID != "dev-1" {
		t.Fatalf("device id = %q", changes.Versions[0].DeviceID)
	}
}

func TestCommitReportsEachCommitsOutcome(t *testing.T) {
	f := newFixture(t)
	f.put(t, storetest.ChunkID(1), "a")
	if _, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, []store.Version{version(1, nil, storetest.ChunkID(1))}); err != nil {
		t.Fatal(err)
	}

	badID := version(2, nil)
	badID.FileID = []byte("short")
	stale := version(3, nil)
	stale.Epoch = 2
	tooBig := version(4, nil)
	tooBig.Size = 65 << 20

	results, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, []store.Version{
		version(5, nil),                       // ok
		badID,                                 // invalid
		version(6, nil, storetest.ChunkID(9)), // missing chunk
		stale,                                 // stale epoch
		version(1, nil),                       // conflict: file 1 exists
		tooBig,                                // too large
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"", "ERROR_CODE_INVALID", "ERROR_CODE_MISSING_CHUNK", "ERROR_CODE_STALE_EPOCH", "ERROR_CODE_CONFLICT", "ERROR_CODE_TOO_LARGE"}
	for i, r := range results {
		got := ""
		if r.Err != nil {
			got = r.Err.Code.String()
		}
		if got != want[i] {
			t.Errorf("result %d = %q, want %q", i, got, want[i])
		}
	}
	if len(results[4].HeadVersionID) != 16 {
		t.Errorf("conflict carries no head: %x", results[4].HeadVersionID)
	}
}

func TestCommitOfOnlyInvalidCommitsReportsThem(t *testing.T) {
	f := newFixture(t)
	if _, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, []store.Version{version(1, nil)}); err != nil {
		t.Fatal(err)
	}
	bad := version(2, nil)
	bad.FileID = []byte("short")
	results, vaultSeq, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, []store.Version{bad})
	if err != nil || len(results) != 1 || apperr.CodeOf(results[0].Err) != apperr.Invalid || vaultSeq != 1 {
		t.Fatalf("results = %+v, vaultSeq %d, err %v", results, vaultSeq, err)
	}
}

func TestCommitBatchSize(t *testing.T) {
	f := newFixture(t)
	if _, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, nil); apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("empty batch err = %v", err)
	}
	batch := make([]store.Version, syncsvc.MaxCommitsPerRequest+1)
	if _, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, batch); apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("oversized batch err = %v", err)
	}
	// A batch of exactly the limit is accepted in full.
	batch = batch[:syncsvc.MaxCommitsPerRequest]
	for i := range batch {
		batch[i] = version(0, nil)
		batch[i].FileID = ids.Bytes(32)
	}
	results, vaultSeq, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, batch)
	if err != nil || len(results) != syncsvc.MaxCommitsPerRequest || vaultSeq != syncsvc.MaxCommitsPerRequest {
		t.Fatalf("batch of exactly %d: %d results, vaultSeq %d, err %v", syncsvc.MaxCommitsPerRequest, len(results), vaultSeq, err)
	}
	for i, r := range results {
		if r.Err != nil {
			t.Fatalf("commit %d of a full batch: %v", i, r.Err)
		}
	}
}

func TestChunksExistBatchSize(t *testing.T) {
	f := newFixture(t)
	batch := make([][]byte, syncsvc.MaxChunkExistsBatch+1)
	for i := range batch {
		batch[i] = ids.Bytes(32)
	}
	if _, err := f.svc.ChunksExist(ctx, f.user.ID, f.vault.ID, nil); apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("empty batch err = %v", err)
	}
	if _, err := f.svc.ChunksExist(ctx, f.user.ID, f.vault.ID, batch); apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("oversized batch err = %v", err)
	}
	exists, err := f.svc.ChunksExist(ctx, f.user.ID, f.vault.ID, batch[:syncsvc.MaxChunkExistsBatch])
	if err != nil || len(exists) != syncsvc.MaxChunkExistsBatch {
		t.Fatalf("batch of exactly %d: %d answers, err %v", syncsvc.MaxChunkExistsBatch, len(exists), err)
	}
}

// validateCommit's bounds hold at their exact values: a field at its limit
// passes (on to the store), one past it is refused.
func TestCommitFieldBounds(t *testing.T) {
	f := newFixture(t)
	maxFileSize := f.limits.MaxFileSizeBytes
	maxChunks := int(maxFileSize/syncsvc.ChunkSize) + 1
	head := version(0, nil)
	head.FileID = ids.Bytes(32)
	if results, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, []store.Version{head}); err != nil || results[0].Err != nil {
		t.Fatalf("seed commit: %+v, err %v", results, err)
	}
	chunks := func(n int) [][]byte {
		out := make([][]byte, n)
		for i := range out {
			out[i] = storetest.ChunkID(byte(i + 1)) // none uploaded
		}
		return out
	}
	cases := []struct {
		name   string
		mutate func(*store.Version)
		want   string // empty: accepted
	}{
		{"base of a version id's length", func(v *store.Version) { v.FileID, v.BaseVersionID = head.FileID, head.VersionID }, ""},
		{"base of another length", func(v *store.Version) { v.BaseVersionID = ids.Bytes(8) }, "ERROR_CODE_INVALID"},
		{"enc_meta at the limit", func(v *store.Version) { v.EncMeta = make([]byte, syncsvc.MaxEncMetaBytes) }, ""},
		{"enc_meta past the limit", func(v *store.Version) { v.EncMeta = make([]byte, syncsvc.MaxEncMetaBytes+1) }, "ERROR_CODE_INVALID"},
		{"size at the limit", func(v *store.Version) { v.Size = maxFileSize }, ""},
		{"size past the limit", func(v *store.Version) { v.Size = maxFileSize + 1 }, "ERROR_CODE_TOO_LARGE"},
		// The chunks are not on the server, so a commit that passes
		// validation comes back MISSING_CHUNK from the store.
		{"most chunks", func(v *store.Version) { v.ChunkIDs = chunks(maxChunks) }, "ERROR_CODE_MISSING_CHUNK"},
		{"one chunk too many", func(v *store.Version) { v.ChunkIDs = chunks(maxChunks + 1) }, "ERROR_CODE_INVALID"},
	}
	commits := make([]store.Version, len(cases))
	for i, tc := range cases {
		commits[i] = version(0, nil)
		commits[i].FileID = ids.Bytes(32)
		tc.mutate(&commits[i])
	}
	results, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, commits)
	if err != nil {
		t.Fatal(err)
	}
	for i, tc := range cases {
		got := ""
		if results[i].Err != nil {
			got = results[i].Err.Code.String()
		}
		if got != tc.want {
			t.Errorf("%s: code %q (%v), want %q", tc.name, got, results[i].Err, tc.want)
		}
	}
}

// commitFiles commits files 1..n, one commit each.
func (f *fixture) commitFiles(t *testing.T, n byte) {
	t.Helper()
	for b := byte(1); b <= n; b++ {
		if _, _, err := f.svc.Commit(ctx, f.user.ID, "d", f.vault.ID, []store.Version{version(b, nil)}); err != nil {
			t.Fatal(err)
		}
	}
}

// requireChangesPage fetches a page of changes and checks its size, more flag
// and, when wantSeq is not 0, the vault seq.
func requireChangesPage(t *testing.T, f *fixture, name string, since int64, limit, wantLen int, wantMore bool, wantSeq int64) {
	t.Helper()
	page, err := f.svc.Changes(ctx, f.user.ID, f.vault.ID, since, limit)
	if err != nil || len(page.Versions) != wantLen || page.More != wantMore {
		t.Fatalf("%s = %+v, err %v", name, page, err)
	}
	if wantSeq != 0 && page.VaultSeq != wantSeq {
		t.Fatalf("%s = %+v, want vault seq %d", name, page, wantSeq)
	}
}

// requireHeadsPage fetches a page of heads after the given file id and checks
// its size and more flag; it returns the page for paging on.
func requireHeadsPage(t *testing.T, f *fixture, name string, after []byte, wantLen int, wantMore bool) syncsvc.HeadsPage {
	t.Helper()
	heads, err := f.svc.Heads(ctx, f.user.ID, f.vault.ID, after, 2)
	if err != nil || len(heads.Heads) != wantLen || heads.More != wantMore {
		t.Fatalf("%s = %+v, err %v", name, heads, err)
	}
	return heads
}

func TestChangesPaging(t *testing.T) {
	f := newFixture(t)
	f.commitFiles(t, 3)
	requireChangesPage(t, f, "page 1", 0, 2, 2, true, 3)
	requireChangesPage(t, f, "page 2", 2, 2, 1, false, 0)
	requireChangesPage(t, f, "caught-up page", 3, 2, 0, false, 3)
	if _, err := f.svc.Changes(ctx, f.user.ID, f.vault.ID, -1, 0); apperr.CodeOf(err) != apperr.Invalid {
		t.Fatalf("negative since err = %v", err)
	}
}

// Review Focus 4: a full last page reports more=true and the page after it is
// empty with more=false, for both Changes and Heads.
func TestPagingAtExactPageBoundary(t *testing.T) {
	f := newFixture(t)
	f.commitFiles(t, 4)
	requireChangesPage(t, f, "full last changes page", 2, 2, 2, true, 0)
	requireChangesPage(t, f, "changes page after boundary", 4, 2, 0, false, 4)

	heads := requireHeadsPage(t, f, "heads page 1", nil, 2, true)
	heads = requireHeadsPage(t, f, "full last heads page", heads.Heads[1].FileID, 2, true)
	requireHeadsPage(t, f, "heads page after boundary", heads.Heads[1].FileID, 0, false)
}
