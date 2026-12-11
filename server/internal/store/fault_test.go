package store_test

import (
	"bytes"
	"strings"
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

// faultCase is a store call whose write event fails part-way through its
// transaction. The call must return an error naming the step, and the
// transaction must roll back: check looks at what must be left as it was.
type faultCase struct {
	name  string
	event string // the write that fails, see store.FailWrites
	want  string // the wrap text the error starts with
	prep  func(t *testing.T, f fixture)
	run   func(f fixture) error
	check func(t *testing.T, f fixture)
}

func runFaultCases(t *testing.T, cases []faultCase) {
	t.Helper()
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			if c.prep != nil {
				c.prep(t, f)
			}
			store.FailWrites(t, f.st, c.event)
			err := c.run(f)
			if err == nil || !strings.HasPrefix(err.Error(), c.want) || !strings.Contains(err.Error(), store.InjectedFailure) {
				t.Fatalf("err = %v, want %q... carrying the injected failure", err, c.want)
			}
			c.check(t, f)
		})
	}
}

// fixtureUsage is what newFixture's four 10-byte chunks take.
const fixtureUsage = 40

// expectChunksUntouched checks that the fixture's chunks and usage are as
// newFixture left them.
func expectChunksUntouched(t *testing.T, f fixture) {
	t.Helper()
	expectUsage(t, f.st, f.vault.OwnerID, fixtureUsage)
	if n := store.CountRows(t, f.st, "chunks"); n != 4 {
		t.Fatalf("chunks = %d, want 4", n)
	}
}

// expectTOTP checks the owner's TOTP secret, pending secret and unused
// recovery codes.
func expectTOTP(t *testing.T, f fixture, secret, pending string, left int) {
	t.Helper()
	got, err := f.st.TOTP(ctx, f.vault.OwnerID)
	if err != nil || string(got.Secret) != secret || string(got.PendingSecret) != pending || got.RecoveryLeft != left {
		t.Fatalf("totp = %+v, err %v; want secret %q, pending %q, %d codes", got, err, secret, pending, left)
	}
}

func enableTOTP(t *testing.T, f fixture) {
	t.Helper()
	noErr(t, f.st.EnableTOTP(ctx, f.vault.OwnerID, []byte("secret"), 5, [][]byte{[]byte("h1")}))
}

func expectTOTPOff(t *testing.T, f fixture) { expectTOTP(t, f, "", "", 0) }
func expectTOTPOn(t *testing.T, f fixture)  { expectTOTP(t, f, "secret", "", 1) }

// expectOnlyFixtureVault checks that a failed CreateVault left no vault.
func expectOnlyFixtureVault(t *testing.T, f fixture) {
	t.Helper()
	expectNotFound(t, errOf(f.st.VaultForMember(ctx, "v2", f.vault.OwnerID)), "new vault")
	if n := store.CountRows(t, f.st, "vaults"); n != 1 {
		t.Fatalf("vaults = %d, want 1", n)
	}
}

func createVault2(f fixture) error {
	return f.st.CreateVault(ctx, store.Vault{ID: "v2", OwnerID: f.vault.OwnerID, EncName: []byte("n")},
		[]store.VaultKey{{Epoch: 1, SealedKey: []byte("k")}})
}

// expectOwnerKept checks that a failed DeleteUser removed nothing.
func expectOwnerKept(t *testing.T, f fixture) {
	t.Helper()
	succeeds(t)(f.st.UserByID(ctx, f.vault.OwnerID))
	succeeds(t)(f.st.VaultForMember(ctx, f.vault.ID, f.vault.OwnerID))
	expectChunksUntouched(t, f)
}

func putBundle(f fixture, bundle string) error {
	b := cancelledKeyBundle
	b.Bundle = []byte(bundle)
	return f.st.PutKeyBundle(ctx, f.vault.OwnerID, b)
}

func TestAccountWritesRollBackOnFailure(t *testing.T) {
	runFaultCases(t, []faultCase{
		{name: "CreateVault row", event: "INSERT ON vaults", want: "create vault: ",
			run: createVault2, check: expectOnlyFixtureVault},
		{name: "CreateVault owner", event: "INSERT ON vault_members", want: "add owner: ",
			run: createVault2, check: expectOnlyFixtureVault},
		{name: "CreateVault key", event: "INSERT ON vault_keys", want: "store vault key: ",
			run: createVault2, check: expectOnlyFixtureVault},
		{name: "DeleteUser data", event: "DELETE ON chunks", want: "delete user data: ",
			run: func(f fixture) error { return errOf(f.st.DeleteUser(ctx, f.vault.OwnerID)) }, check: expectOwnerKept},
		{name: "DeleteUser row", event: "DELETE ON users", want: "delete user: ",
			run: func(f fixture) error { return errOf(f.st.DeleteUser(ctx, f.vault.OwnerID)) }, check: expectOwnerKept},
		{name: "PutKeyBundle first", event: "INSERT ON key_bundles", want: "write key bundle: ",
			run: func(f fixture) error { return putBundle(f, "new") },
			check: func(t *testing.T, f fixture) {
				expectNotFound(t, errOf(f.st.KeyBundle(ctx, f.vault.OwnerID)), "key bundle")
			}},
		{name: "PutKeyBundle replace", event: "UPDATE ON key_bundles", want: "write key bundle: ",
			prep: func(t *testing.T, f fixture) { noErr(t, putBundle(f, "old")) },
			run:  func(f fixture) error { return putBundle(f, "new") },
			check: func(t *testing.T, f fixture) {
				if got, _ := f.st.KeyBundle(ctx, f.vault.OwnerID); string(got.Bundle) != "old" {
					t.Fatalf("bundle = %q, want the old one", got.Bundle)
				}
			}},
	})
}

func TestTOTPWritesRollBackOnFailure(t *testing.T) {
	enable := func(f fixture) error {
		return f.st.EnableTOTP(ctx, f.vault.OwnerID, []byte("new-secret"), 9, [][]byte{[]byte("n1"), []byte("n2")})
	}
	runFaultCases(t, []faultCase{
		{name: "EnableTOTP clear codes", event: "DELETE ON totp_recovery_codes", want: "delete recovery codes: ",
			prep: enableTOTP, run: enable, check: expectTOTPOn},
		{name: "EnableTOTP secret", event: "UPDATE ON users", want: "enable totp: ",
			run: enable, check: expectTOTPOff},
		{name: "EnableTOTP store code", event: "INSERT ON totp_recovery_codes", want: "store recovery code: ",
			run: enable, check: expectTOTPOff},
		{name: "DisableTOTP", event: "UPDATE ON users", want: "disable totp: ", prep: enableTOTP,
			run: func(f fixture) error { return f.st.DisableTOTP(ctx, f.vault.OwnerID) }, check: expectTOTPOn},
		{name: "ReplaceRecoveryCodes", event: "INSERT ON totp_recovery_codes", want: "store recovery code: ",
			prep: enableTOTP,
			run: func(f fixture) error {
				return errOf(f.st.ReplaceRecoveryCodes(ctx, f.vault.OwnerID, [][]byte{[]byte("n1"), []byte("n2")}))
			},
			check: expectTOTPOn},
		{name: "ConfirmTOTP", event: "UPDATE ON users", want: "confirm totp: ",
			prep: func(t *testing.T, f fixture) { succeeds(t)(f.st.SetPendingTOTP(ctx, f.vault.OwnerID, []byte("p"))) },
			run: func(f fixture) error {
				return errOf(f.st.ConfirmTOTP(ctx, f.vault.OwnerID, []byte("p"), 5, [][]byte{[]byte("h1")}))
			},
			check: func(t *testing.T, f fixture) { expectTOTP(t, f, "", "p", 0) }},
	})
}

func insertChunk9(f fixture) error {
	return errOf(f.st.InsertChunk(ctx, store.Chunk{VaultID: f.vault.ID, ChunkID: storetest.ChunkID(9), BlobKey: "k9", Size: 5}))
}

// expectChunk9Absent checks that a failed InsertChunk recorded nothing.
func expectChunk9Absent(t *testing.T, f fixture) {
	t.Helper()
	expectNotFound(t, errOf3(f.st.ChunkBlob(ctx, f.vault.ID, storetest.ChunkID(9))), "chunk 9")
	expectChunksUntouched(t, f)
}

func commitFile1(f fixture) error {
	return errOf(f.st.Commit(ctx, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1))))
}

// expectNothingCommitted checks that a failed commit left no version and did
// not advance the vault's seq.
func expectNothingCommitted(t *testing.T, f fixture) {
	t.Helper()
	if changes, _ := f.st.Changes(ctx, f.vault.ID, 0, 10); len(changes) != 0 {
		t.Fatalf("changes = %+v, want none", changes)
	}
	if v, _ := f.st.VaultForMember(ctx, f.vault.ID, f.vault.OwnerID); v.Seq != 0 {
		t.Fatalf("vault seq = %d, want 0", v.Seq)
	}
	for _, table := range []string{"versions", "version_chunks", "files"} {
		if n := store.CountRows(t, f.st, table); n != 0 {
			t.Fatalf("%s = %d rows, want 0", table, n)
		}
	}
}

func TestSyncWritesRollBackOnFailure(t *testing.T) {
	commitCase := func(event, want string) faultCase {
		return faultCase{name: "Commit " + want, event: event, want: want, run: commitFile1, check: expectNothingCommitted}
	}
	runFaultCases(t, []faultCase{
		{name: "InsertChunk new", event: "INSERT ON chunks", want: "insert chunk: ",
			run: insertChunk9, check: expectChunk9Absent},
		{name: "InsertChunk usage", event: "UPDATE ON vaults", want: "add usage: ",
			run: insertChunk9, check: expectChunk9Absent},
		{name: "InsertChunk existing", event: "UPDATE ON chunks", want: "touch chunk: ",
			run: func(f fixture) error {
				return errOf(f.st.InsertChunk(ctx, store.Chunk{VaultID: f.vault.ID, ChunkID: storetest.ChunkID(1), BlobKey: "k", Size: 10}))
			},
			check: expectChunksUntouched},
		{name: "TouchChunks", event: "UPDATE ON chunks", want: "touch chunk: ",
			run: func(f fixture) error {
				return errOf(f.st.TouchChunks(ctx, f.vault.ID, [][]byte{storetest.ChunkID(1)}))
			},
			check: expectChunksUntouched},
		commitCase("UPDATE ON vaults WHEN NEW.seq = OLD.seq", "lock vault: "),
		commitCase("UPDATE ON chunks", "touch chunk: "),
		commitCase("UPDATE ON vaults WHEN NEW.seq != OLD.seq", "advance seq: "),
		commitCase("INSERT ON versions", "insert version: "),
		commitCase("INSERT ON version_chunks", "insert chunk ref: "),
		commitCase("INSERT ON files", "set head: "),
	})
}

// supersede commits two versions of file 1 and lets 31 days pass, so history
// pruning at 30 days deletes the first.
func supersede(t *testing.T, f fixture) {
	t.Helper()
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), v1.VersionID, storetest.ChunkID(2)))
	f.clk.Advance(31 * day)
}

func pruneHistory(f fixture) error {
	return errOf(f.st.Prune(ctx, store.PrunePolicy{HistoryCutoffMs: historyCutoff(f)}))
}

func expectHistoryKept(t *testing.T, f fixture) {
	t.Helper()
	if hist, _ := f.st.History(ctx, f.vault.ID, storetest.FileID(1)); len(hist) != 2 || len(hist[1].ChunkIDs) != 1 {
		t.Fatalf("history = %+v, want both versions with their chunks", hist)
	}
}

// trashFile commits file 1, deletes it and lets 31 days pass, so a trash
// purge at 30 days empties it.
func trashFile(t *testing.T, f fixture) {
	t.Helper()
	v1 := storetest.MustCommit(t, f.st, storetest.NewVersion(f.vault.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	deleteFile(t, f, storetest.FileID(1), v1.VersionID)
	f.clk.Advance(31 * day)
}

func purgeTrash(f fixture) error {
	return errOf(f.st.Prune(ctx, store.PrunePolicy{TrashCutoffMs: historyCutoff(f)}))
}

func expectStillInTrash(t *testing.T, f fixture) {
	t.Helper()
	if trash, _ := f.st.Trash(ctx, f.vault.ID); len(trash) != 1 || !bytes.Equal(trash[0].FileID, storetest.FileID(1)) {
		t.Fatalf("trash = %+v, want file 1", trash)
	}
	if n := store.CountRows(t, f.st, "version_chunks"); n != 1 {
		t.Fatalf("version_chunks = %d, want 1", n)
	}
}

func deleteDeadChunk1(f fixture) error {
	c := store.DeadChunk{VaultID: f.vault.ID, ChunkID: storetest.ChunkID(1), BlobKey: "k", Size: 10}
	return errOf(f.st.DeleteDeadChunks(ctx, []store.DeadChunk{c}, f.clk.Now().Add(day).UnixMilli()))
}

func TestMaintenanceWritesRollBackOnFailure(t *testing.T) {
	runFaultCases(t, []faultCase{
		{name: "history chunk refs", event: "DELETE ON version_chunks", want: "delete chunk refs: ",
			prep: supersede, run: pruneHistory, check: expectHistoryKept},
		{name: "history versions", event: "DELETE ON versions", want: "delete versions: ",
			prep: supersede, run: pruneHistory, check: expectHistoryKept},
		{name: "trash lock", event: "UPDATE ON files", want: "lock file: ",
			prep: trashFile, run: purgeTrash, check: expectStillInTrash},
		{name: "trash chunk refs", event: "DELETE ON version_chunks", want: "purge chunk refs: ",
			prep: trashFile, run: purgeTrash, check: expectStillInTrash},
		{name: "trash versions", event: "DELETE ON versions", want: "purge versions: ",
			prep: trashFile, run: purgeTrash, check: expectStillInTrash},
		{name: "dead chunk row", event: "DELETE ON chunks", want: "delete chunk: ",
			run: deleteDeadChunk1, check: expectChunksUntouched},
		{name: "dead chunk usage", event: "UPDATE ON vaults", want: "reduce usage: ",
			run: deleteDeadChunk1, check: expectChunksUntouched},
		{name: "orphan candidates", event: "INSERT ON orphan_candidates", want: "record orphan candidates: ",
			run: func(f fixture) error { return f.st.RecordOrphanCandidates(ctx, []string{"a", "b"}, "me", f.clk.Now()) },
			check: func(t *testing.T, f fixture) {
				if n, err := f.st.CountOrphanCandidates(ctx); n != 0 || err != nil {
					t.Fatalf("candidates = %d, err %v; want 0", n, err)
				}
			}},
	})
}
