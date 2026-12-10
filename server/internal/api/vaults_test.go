package api_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"io"
	"net/http"
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/api"
	"github.com/jfms7s/obsidian-sync/server/internal/apperr"
	obsyncv1 "github.com/jfms7s/obsidian-sync/server/internal/gen/obsync/v1"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
)

func (e *testEnv) createVault(token string) string {
	e.t.Helper()
	id := ids.New()
	var v obsyncv1.Vault
	status, apiErr := e.do("POST", "/v1/vaults", token, &obsyncv1.CreateVaultRequest{
		VaultId: id,
		EncName: []byte("encrypted name"),
		Keys:    []*obsyncv1.VaultKey{{Epoch: 0, SealedKey: []byte("naming")}, {Epoch: 1, SealedKey: []byte("epoch1")}},
	}, &v)
	if status != http.StatusCreated {
		e.t.Fatalf("create vault: %d %v", status, apiErr)
	}
	return id
}

func TestVaultLifecycle(t *testing.T) {
	e := newTestEnv(t)
	e.createUser("alice", "correct horse")
	token, _ := e.login("alice", "correct horse")
	id := e.createVault(token)

	var list obsyncv1.ListVaultsResponse
	e.do("GET", "/v1/vaults", token, nil, &list)
	if len(list.Vaults) != 1 || list.Vaults[0].VaultId != id || list.Vaults[0].CurrentEpoch != 1 || string(list.Vaults[0].EncName) != "encrypted name" {
		t.Fatalf("vaults = %v", list.Vaults)
	}
	var keys obsyncv1.VaultKeysResponse
	e.do("GET", "/v1/vaults/"+id+"/keys", token, nil, &keys)
	if len(keys.Keys) != 2 || keys.Keys[0].Epoch != 0 || string(keys.Keys[1].SealedKey) != "epoch1" {
		t.Fatalf("keys = %v", keys.Keys)
	}
	status, apiErr := e.do("POST", "/v1/vaults", token, &obsyncv1.CreateVaultRequest{
		VaultId: id, EncName: []byte("x"),
		Keys: []*obsyncv1.VaultKey{{Epoch: 0, SealedKey: []byte("a")}, {Epoch: 1, SealedKey: []byte("b")}},
	}, nil)
	wantErr(t, status, apiErr, 400, apperr.Invalid)
}

func TestCreateVaultValidation(t *testing.T) {
	e := newTestEnv(t)
	e.createUser("alice", "correct horse")
	token, _ := e.login("alice", "correct horse")
	keys := []*obsyncv1.VaultKey{{Epoch: 0, SealedKey: []byte("a")}, {Epoch: 1, SealedKey: []byte("b")}}
	for name, req := range map[string]*obsyncv1.CreateVaultRequest{
		"bad id":        {VaultId: "../x", EncName: []byte("n"), Keys: keys},
		"no name":       {VaultId: ids.New(), Keys: keys},
		"missing epoch": {VaultId: ids.New(), EncName: []byte("n"), Keys: keys[:1]},
		"extra epoch":   {VaultId: ids.New(), EncName: []byte("n"), Keys: append(keys, &obsyncv1.VaultKey{Epoch: 2, SealedKey: []byte("c")})},
	} {
		status, apiErr := e.do("POST", "/v1/vaults", token, req, nil)
		if status != 400 || apiErr.Code != apperr.Invalid {
			t.Errorf("%s: %d %v", name, status, apiErr)
		}
	}
}

// syncFlow is the state shared by the steps of TestSyncFlow.
type syncFlow struct {
	t        *testing.T
	e        *testEnv
	token    string
	deviceID string
	base     string
	chunkID  []byte
	chunkHex string
	fileID   []byte
	v1       []byte
}

func (f *syncFlow) chunkExists() []bool {
	f.t.Helper()
	var exists obsyncv1.ChunkExistsResponse
	f.e.do("POST", f.base+"/chunks/exists", f.token, &obsyncv1.ChunkExistsRequest{ChunkIds: [][]byte{f.chunkID}}, &exists)
	return exists.Exists
}

func (f *syncFlow) commit(c *obsyncv1.Commit) *obsyncv1.CommitResponse {
	f.t.Helper()
	var cr obsyncv1.CommitResponse
	f.e.do("POST", f.base+"/commit", f.token, &obsyncv1.CommitRequest{Commits: []*obsyncv1.Commit{c}}, &cr)
	return &cr
}

func (f *syncFlow) uploadChunk() {
	f.t.Helper()
	if exists := f.chunkExists(); len(exists) != 1 || exists[0] {
		f.t.Fatalf("exists before upload = %v", exists)
	}
	if status, body := f.e.doRaw("PUT", f.base+"/chunks/"+f.chunkHex, f.token, []byte("ciphertext")); status != http.StatusNoContent {
		f.t.Fatalf("put chunk = %d %q", status, body)
	}
	if !f.chunkExists()[0] {
		f.t.Fatal("chunk missing after upload")
	}
	if status, body := f.e.doRaw("GET", f.base+"/chunks/"+f.chunkHex, f.token, nil); status != 200 || string(body) != "ciphertext" {
		f.t.Fatalf("get chunk = %d %q", status, body)
	}
}

func (f *syncFlow) commitFirstVersion() {
	f.t.Helper()
	cr := f.commit(&obsyncv1.Commit{
		FileId: f.fileID, VersionId: f.v1, Epoch: 1, EncMeta: []byte("meta"), ChunkIds: [][]byte{f.chunkID}, Size: 10,
	})
	if len(cr.Results) != 1 || !cr.Results[0].Ok || cr.Results[0].Seq != 1 || cr.VaultSeq != 1 {
		f.t.Fatalf("commit = %v", cr)
	}
}

func (f *syncFlow) checkChangesAndHeads() {
	f.t.Helper()
	f.checkChanges()
	f.checkHeads()
}

func (f *syncFlow) checkChanges() {
	f.t.Helper()
	var changes obsyncv1.ChangesResponse
	f.e.do("GET", f.base+"/changes?since=0", f.token, nil, &changes)
	if len(changes.Versions) != 1 || changes.More || changes.VaultSeq != 1 {
		f.t.Fatalf("changes = %v", &changes)
	}
	got := changes.Versions[0]
	if !bytes.Equal(got.VersionId, f.v1) || got.DeviceId != f.deviceID || len(got.ChunkIds) != 1 || got.Size != 10 || got.Seq != 1 {
		f.t.Fatalf("version = %v", got)
	}
}

func (f *syncFlow) checkHeads() {
	f.t.Helper()
	var heads obsyncv1.HeadsResponse
	f.e.do("GET", f.base+"/heads", f.token, nil, &heads)
	if len(heads.Heads) != 1 || !bytes.Equal(heads.Heads[0].VersionId, f.v1) {
		f.t.Fatalf("heads = %v", heads.Heads)
	}
}

// checkConflict has a second device that never saw v1 also create the file.
func (f *syncFlow) checkConflict() {
	f.t.Helper()
	cr := f.commit(&obsyncv1.Commit{FileId: f.fileID, VersionId: ids.Bytes(16), Epoch: 1, EncMeta: []byte("meta")})
	if cr.Results[0].Ok || cr.Results[0].Error.Code != apperr.Conflict || !bytes.Equal(cr.Results[0].HeadVersionId, f.v1) {
		f.t.Fatalf("conflict result = %v", cr.Results[0])
	}
}

// checkDelete deletes the file; it then shows in the trash and has two
// history entries.
func (f *syncFlow) checkDelete() {
	f.t.Helper()
	cr := f.commit(&obsyncv1.Commit{
		FileId: f.fileID, VersionId: ids.Bytes(16), BaseVersionId: f.v1, Epoch: 1, EncMeta: []byte("meta"), Deleted: true,
	})
	if !cr.Results[0].Ok || cr.Results[0].Seq != 2 {
		f.t.Fatalf("delete = %v", cr.Results[0])
	}
	var trash obsyncv1.VersionsResponse
	f.e.do("GET", f.base+"/trash", f.token, nil, &trash)
	if len(trash.Versions) != 1 || !trash.Versions[0].Deleted {
		f.t.Fatalf("trash = %v", trash.Versions)
	}
	var hist obsyncv1.VersionsResponse
	f.e.do("GET", f.base+"/files/"+hex.EncodeToString(f.fileID)+"/history", f.token, nil, &hist)
	if len(hist.Versions) != 2 || !hist.Versions[0].Deleted {
		f.t.Fatalf("history = %v", hist.Versions)
	}
}

func TestSyncFlow(t *testing.T) {
	e := newTestEnv(t)
	e.createUser("alice", "correct horse")
	token, deviceID := e.login("alice", "correct horse")
	chunkID := bytes.Repeat([]byte{0xab}, 32)
	f := &syncFlow{t: t, e: e, token: token, deviceID: deviceID, base: "/v1/vaults/" + e.createVault(token),
		chunkID: chunkID, chunkHex: hex.EncodeToString(chunkID), fileID: bytes.Repeat([]byte{0x01}, 32), v1: ids.Bytes(16)}

	f.uploadChunk()
	f.commitFirstVersion()
	f.checkChangesAndHeads()
	f.checkConflict()
	f.checkDelete()
}

func TestOtherUsersCannotReachAVault(t *testing.T) {
	e := newTestEnv(t)
	e.createUser("alice", "correct horse")
	e.createUser("bob", "battery staple")
	alice, _ := e.login("alice", "correct horse")
	bob, _ := e.login("bob", "battery staple")
	vault := e.createVault(alice)
	chunkHex := hex.EncodeToString(bytes.Repeat([]byte{1}, 32))

	for _, path := range []string{"/keys", "/changes", "/heads", "/trash", "/chunks/" + chunkHex} {
		status, apiErr := e.do("GET", "/v1/vaults/"+vault+path, bob, nil, nil)
		if status != 404 || apiErr.Code != apperr.VaultNotFound {
			t.Errorf("GET %s = %d %v", path, status, apiErr)
		}
	}
	if status, _ := e.doRaw("PUT", "/v1/vaults/"+vault+"/chunks/"+chunkHex, bob, []byte("x")); status != 404 {
		t.Errorf("PUT chunk = %d", status)
	}
	// A malformed vault id is answered like a foreign one.
	status, apiErr := e.do("GET", "/v1/vaults/not-a-vault/keys", alice, nil, nil)
	wantErr(t, status, apiErr, 404, apperr.VaultNotFound)
}

func TestRequestValidation(t *testing.T) {
	e := newTestEnv(t)
	e.createUser("alice", "correct horse")
	token, _ := e.login("alice", "correct horse")
	vault := e.createVault(token)
	base := "/v1/vaults/" + vault

	if status, _ := e.doRaw("GET", base+"/changes?since=abc", token, nil); status != 400 {
		t.Errorf("bad since = %d", status)
	}
	if status, _ := e.doRaw("GET", base+"/heads?after=zz", token, nil); status != 400 {
		t.Errorf("bad after = %d", status)
	}
	if status, _ := e.doRaw("PUT", base+"/chunks/abc", token, []byte("x")); status != 400 {
		t.Errorf("bad chunk id = %d", status)
	}

	// A streamed body has no Content-Length.
	pr, pw := io.Pipe()
	go func() { _, _ = pw.Write([]byte("data")); _ = pw.Close() }()
	req, _ := http.NewRequest("PUT", e.url+base+"/chunks/"+hex.EncodeToString(bytes.Repeat([]byte{2}, 32)), pr)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Errorf("chunked upload = %d, want 400", resp.StatusCode)
	}
}

// keysRaceStore simulates the user losing membership between any membership
// check and the key lookup: VaultKeys reports the vault as not found.
type keysRaceStore struct{ *store.Store }

func (keysRaceStore) VaultKeys(context.Context, string, string) ([]store.VaultKey, error) {
	return nil, store.ErrNotFound
}

func TestVaultKeysMembershipRaceIsNotFound(t *testing.T) {
	e := newTestEnvWrapped(t, func(st *store.Store) api.Store { return keysRaceStore{st} })
	e.createUser("alice", "correct horse")
	alice, _ := e.login("alice", "correct horse")
	vault := e.createVault(alice)
	status, apiErr := e.do("GET", "/v1/vaults/"+vault+"/keys", alice, nil, nil)
	wantErr(t, status, apiErr, 404, apperr.VaultNotFound)
}
