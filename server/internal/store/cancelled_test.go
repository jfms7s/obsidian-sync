package store_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

// errOf drops a call's result and keeps its error.
func errOf[T any](_ T, err error) error { return err }

// errOf3 drops a three-value call's results and keeps its error.
func errOf3[A, B any](_ A, _ B, err error) error { return err }

// cancelledCall is a store call made with a cancelled context, as a request
// whose client went away makes it, and the wrap text its error must start with.
type cancelledCall struct {
	name string
	want string
	call func(ctx context.Context, st *store.Store) error
}

var cancelledKeyBundle = store.KeyBundle{PublicEncKey: make([]byte, 32), PublicSignKey: make([]byte, 32), Bundle: []byte("b")}

var accountCalls = []cancelledCall{
	{"UserByID", "scan user: ", func(c context.Context, st *store.Store) error { return errOf(st.UserByID(c, "u")) }},
	{"CreateUser", "create user: ", func(c context.Context, st *store.Store) error {
		return st.CreateUser(c, store.User{ID: "u2", Username: "bob", PasswordHash: "h"})
	}},
	{"ListUsers", "list users: ", func(c context.Context, st *store.Store) error { return errOf(st.ListUsers(c)) }},
	{"SetPassword", "set password: ", func(c context.Context, st *store.Store) error { return st.SetPassword(c, "u", "h") }},
	{"DeviceByTokenHash", "scan device: ", func(c context.Context, st *store.Store) error {
		return errOf(st.DeviceByTokenHash(c, []byte("t")))
	}},
	{"CreateDevice", "create device: ", func(c context.Context, st *store.Store) error {
		return st.CreateDevice(c, store.Device{ID: "d", UserID: "u"}, []byte("t"))
	}},
	{"ListDevices", "list devices: ", func(c context.Context, st *store.Store) error { return errOf(st.ListDevices(c, "u")) }},
	{"RevokeDevice", "revoke device: ", func(c context.Context, st *store.Store) error { return st.RevokeDevice(c, "u", "d") }},
	{"RevokeAllDevices", "revoke devices: ", func(c context.Context, st *store.Store) error {
		return errOf(st.RevokeAllDevices(c, "u"))
	}},
	{"UserFootprint", "count user data: ", func(c context.Context, st *store.Store) error {
		return errOf(st.UserFootprint(c, "u"))
	}},
	{"TouchDevice", "touch device: ", func(c context.Context, st *store.Store) error { return st.TouchDevice(c, "d") }},
	{"KeyBundle", "read key bundle: ", func(c context.Context, st *store.Store) error { return errOf(st.KeyBundle(c, "u")) }},
	{"PutKeyBundle", "begin transaction: ", func(c context.Context, st *store.Store) error { return st.PutKeyBundle(c, "u", cancelledKeyBundle) }},
	{"DeleteUser", "begin transaction: ", func(c context.Context, st *store.Store) error { return errOf(st.DeleteUser(c, "u")) }},
	{"ServerStats", "server stats: ", func(c context.Context, st *store.Store) error { return errOf(st.ServerStats(c)) }},
}

var totpCalls = []cancelledCall{
	{"TOTP", "totp state: ", func(c context.Context, st *store.Store) error { return errOf(st.TOTP(c, "u")) }},
	{"EnableTOTP", "begin transaction: ", func(c context.Context, st *store.Store) error {
		return st.EnableTOTP(c, "u", []byte("s"), 1, nil)
	}},
	{"UseTOTPStep", "use totp step: ", func(c context.Context, st *store.Store) error {
		return errOf(st.UseTOTPStep(c, "u", []byte("s"), 1))
	}},
	{"UseRecoveryCode", "use recovery code: ", func(c context.Context, st *store.Store) error {
		return errOf(st.UseRecoveryCode(c, "u", []byte("h")))
	}},
	{"SetPendingTOTP", "begin totp: ", func(c context.Context, st *store.Store) error {
		return errOf(st.SetPendingTOTP(c, "u", []byte("s")))
	}},
}

var vaultCalls = []cancelledCall{
	{"CreateVault", "begin transaction: ", func(c context.Context, st *store.Store) error {
		return st.CreateVault(c, store.Vault{ID: "v", OwnerID: "u"}, nil)
	}},
	{"ListVaults", "list vaults: ", func(c context.Context, st *store.Store) error { return errOf(st.ListVaults(c, "u")) }},
	{"VaultForMember", "scan vault: ", func(c context.Context, st *store.Store) error {
		return errOf(st.VaultForMember(c, "v", "u"))
	}},
	{"VaultKeys", "vault keys: ", func(c context.Context, st *store.Store) error { return errOf(st.VaultKeys(c, "v", "u")) }},
	{"UsageBytes", "usage: ", func(c context.Context, st *store.Store) error { return errOf(st.UsageBytes(c, "u")) }},
	{"OwnedVaultUsage", "vault usage: ", func(c context.Context, st *store.Store) error {
		return errOf(st.OwnedVaultUsage(c, "u"))
	}},
	{"ChunkBlob", "chunk blob: ", func(c context.Context, st *store.Store) error {
		return errOf3(st.ChunkBlob(c, "v", storetest.ChunkID(1)))
	}},
	{"InsertChunk", "begin transaction: ", func(c context.Context, st *store.Store) error {
		return errOf(st.InsertChunk(c, store.Chunk{VaultID: "v", ChunkID: storetest.ChunkID(1), BlobKey: "k"}))
	}},
	{"Commit", "begin transaction: ", func(c context.Context, st *store.Store) error {
		return errOf(st.Commit(c, storetest.NewVersion("v", storetest.FileID(1), nil)))
	}},
	{"Changes", "query versions: ", func(c context.Context, st *store.Store) error { return errOf(st.Changes(c, "v", 0, 10)) }},
	{"Heads", "heads: ", func(c context.Context, st *store.Store) error { return errOf(st.Heads(c, "v", nil, 10)) }},
}

var maintenanceCalls = []cancelledCall{
	{"Ping", "", func(c context.Context, st *store.Store) error { return st.Ping(c) }},
	{"Snapshot", "snapshot: ", func(c context.Context, st *store.Store) error {
		return st.Snapshot(c, "/nonexistent-obsync-dir/snapshot.db")
	}},
	{"ChunkRefs", "list chunks: ", func(c context.Context, st *store.Store) error { return errOf(st.ChunkRefs(c)) }},
	{"ExportCounts", "count rows: ", func(c context.Context, st *store.Store) error { return errOf(st.ExportCounts(c)) }},
	{"Migrate", "create schema_migrations: ", func(c context.Context, st *store.Store) error { return st.Migrate(c) }},
	{"AcquireLease", "acquire lease: ", func(c context.Context, st *store.Store) error {
		return errOf(st.AcquireLease(c, "gc", "me", time.Minute))
	}},
	{"LeaseExpiry", "lease expiry: ", func(c context.Context, st *store.Store) error { return errOf3(st.LeaseExpiry(c, "gc")) }},
	{"ReleaseLease", "release lease: ", func(c context.Context, st *store.Store) error { return st.ReleaseLease(c, "gc", "me") }},
	{"Prune trash", "find expired trash: ", func(c context.Context, st *store.Store) error {
		return errOf(st.Prune(c, store.PrunePolicy{TrashCutoffMs: 1}))
	}},
	{"Prune max versions", "begin transaction: ", func(c context.Context, st *store.Store) error {
		return errOf(st.Prune(c, store.PrunePolicy{MaxVersions: 1}))
	}},
	{"DeadChunks", "dead chunks: ", func(c context.Context, st *store.Store) error { return errOf(st.DeadChunks(c, 1, 10)) }},
	{"BlobKeysExist", "look up blob keys: ", func(c context.Context, st *store.Store) error {
		return errOf(st.BlobKeysExist(c, []string{"k"}))
	}},
	{"HasChunks", "any chunks: ", func(c context.Context, st *store.Store) error { return errOf(st.HasChunks(c)) }},
	{"LastChunkActivity", "last chunk activity: ", func(c context.Context, st *store.Store) error {
		return errOf3(st.LastChunkActivity(c))
	}},
	{"OrphanCandidates", "look up orphan candidates: ", func(c context.Context, st *store.Store) error {
		return errOf(st.OrphanCandidates(c, []string{"k"}))
	}},
	{"RecordOrphanCandidates", "record orphan candidates: ", func(c context.Context, st *store.Store) error {
		return st.RecordOrphanCandidates(c, []string{"k"}, "me", time.Now())
	}},
	{"DropOrphanCandidates", "drop orphan candidates: ", func(c context.Context, st *store.Store) error {
		return st.DropOrphanCandidates(c, []string{"k"})
	}},
	{"DropOrphanCandidatesSeenBefore", "drop unseen orphan candidates: ", func(c context.Context, st *store.Store) error {
		return errOf(st.DropOrphanCandidatesSeenBefore(c, time.Now()))
	}},
	{"CountOrphanCandidates", "count orphan candidates: ", func(c context.Context, st *store.Store) error {
		return errOf(st.CountOrphanCandidates(c))
	}},
	{"ClaimJobRun", "claim job run: ", func(c context.Context, st *store.Store) error {
		return errOf(st.ClaimJobRun(c, "sweep", time.Now(), time.Hour))
	}},
}

// A call whose context is already cancelled fails with an error that names
// the operation and wraps context.Canceled, and it does not hold on to the
// store's one connection: the next call with a live context still works.
func TestCancelledContextFailsEveryCall(t *testing.T) {
	st, _ := storetest.New(t)
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	for _, group := range [][]cancelledCall{accountCalls, totpCalls, vaultCalls, maintenanceCalls} {
		for _, c := range group {
			err := c.call(cancelled, st)
			if !errors.Is(err, context.Canceled) || !strings.HasPrefix(err.Error(), c.want) {
				t.Errorf("%s: err = %v, want %q wrapping context.Canceled", c.name, err, c.want+"...")
			}
		}
	}
	if s := store.DBStats(st); s.InUse != 0 {
		t.Fatalf("%d connections still in use after the cancelled calls", s.InUse)
	}
	storetest.SeedUser(t, st, "alice")
}
