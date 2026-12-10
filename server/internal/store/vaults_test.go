package store_test

import (
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

func TestVaultLifecycle(t *testing.T) {
	st, clk := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	v := store.Vault{ID: ids.New(), OwnerID: alice.ID, EncName: []byte("enc-name")}
	keys := []store.VaultKey{{Epoch: 1, SealedKey: []byte("k1")}, {Epoch: 0, SealedKey: []byte("k0")}}
	noErr(t, st.CreateVault(ctx, v, keys))
	if err := st.CreateVault(ctx, v, keys); !errors.Is(err, store.ErrExists) {
		t.Fatalf("duplicate vault err = %v", err)
	}

	expectMemberView(t, st, clk, v, alice.ID, bob.ID)

	gotKeys, err := st.VaultKeys(ctx, v.ID, alice.ID)
	if err != nil || len(gotKeys) != 2 || gotKeys[0].Epoch != 0 || string(gotKeys[1].SealedKey) != "k1" {
		t.Fatalf("keys = %+v, err %v", gotKeys, err)
	}
	if used, err := st.UsageBytes(ctx, alice.ID); err != nil || used != 0 {
		t.Fatalf("usage = %d, err %v", used, err)
	}
}

// expectMemberView checks what the owner and a non-member see of the vault.
func expectMemberView(t *testing.T, st *store.Store, clk *storetest.Clock, v store.Vault, ownerID, otherID string) {
	t.Helper()
	got, err := st.VaultForMember(ctx, v.ID, ownerID)
	if err != nil {
		t.Fatal(err)
	}
	if got.OwnerID != ownerID || string(got.EncName) != "enc-name" || got.Seq != 0 || got.CurrentEpoch != 1 || got.CreatedAtMs != clk.Now().UnixMilli() {
		t.Fatalf("got %+v", got)
	}
	_, err = st.VaultForMember(ctx, v.ID, otherID)
	expectNotFound(t, err, "non-member")
	expectVaultList(t, st, v, ownerID, otherID)
}

// expectVaultList checks that the owner lists the vault and the other user
// does not.
func expectVaultList(t *testing.T, st *store.Store, v store.Vault, ownerID, otherID string) {
	t.Helper()
	list, err := st.ListVaults(ctx, ownerID)
	if err != nil || len(list) != 1 || list[0].ID != v.ID {
		t.Fatalf("list = %+v, err %v", list, err)
	}
	if list, _ := st.ListVaults(ctx, otherID); len(list) != 0 {
		t.Fatalf("bob sees %+v", list)
	}
}

func TestCreateVaultRejectsDuplicateEpoch(t *testing.T) {
	st, _ := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	v := store.Vault{ID: ids.New(), OwnerID: alice.ID, EncName: []byte("n")}
	keys := []store.VaultKey{{Epoch: 0, SealedKey: []byte("k0")}, {Epoch: 1, SealedKey: []byte("a")}, {Epoch: 1, SealedKey: []byte("b")}}
	if err := st.CreateVault(ctx, v, keys); !errors.Is(err, store.ErrInvalid) {
		t.Fatalf("err = %v, want ErrInvalid", err)
	}
	if _, err := st.VaultForMember(ctx, v.ID, alice.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("rejected vault was stored: err = %v", err)
	}
}

func TestVaultKeysForNonMember(t *testing.T) {
	st, _ := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	v := storetest.SeedVault(t, st, alice.ID)
	if _, err := st.VaultKeys(ctx, v.ID, bob.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("non-member err = %v, want ErrNotFound", err)
	}
	if _, err := st.VaultKeys(ctx, ids.New(), alice.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown vault err = %v, want ErrNotFound", err)
	}
	// A member without any sealed keys gets an empty list, not ErrNotFound.
	empty := store.Vault{ID: ids.New(), OwnerID: alice.ID, EncName: []byte("n")}
	if err := st.CreateVault(ctx, empty, nil); err != nil {
		t.Fatal(err)
	}
	if keys, err := st.VaultKeys(ctx, empty.ID, alice.ID); err != nil || len(keys) != 0 {
		t.Fatalf("keys = %+v, err = %v, want none", keys, err)
	}
}

func TestOwnedVaultUsage(t *testing.T) {
	st, clk := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	keys := []store.VaultKey{{Epoch: 0, SealedKey: []byte("k0")}, {Epoch: 1, SealedKey: []byte("k1")}}
	newVault := func(owner string) string {
		t.Helper()
		id := ids.New()
		if err := st.CreateVault(ctx, store.Vault{ID: id, OwnerID: owner, EncName: []byte("n")}, keys); err != nil {
			t.Fatal(err)
		}
		clk.Advance(time.Millisecond) // keep creation order stable
		return id
	}
	put := func(vault string, size int64) {
		t.Helper()
		if _, err := st.InsertChunk(ctx, store.Chunk{VaultID: vault, ChunkID: ids.Bytes(32), BlobKey: ids.New(), Size: size}); err != nil {
			t.Fatal(err)
		}
	}
	first, second, bobs := newVault(alice.ID), newVault(alice.ID), newVault(bob.ID)
	put(first, 10)
	put(first, 5)
	put(second, 3)
	put(bobs, 100)
	// A vault bob shares with alice counts against bob only.
	store.AddMember(t, st, bobs, alice.ID, "editor")

	got, err := st.OwnedVaultUsage(ctx, alice.ID)
	if err != nil {
		t.Fatal(err)
	}
	want := []store.VaultUsage{{VaultID: first, BytesUsed: 15}, {VaultID: second, BytesUsed: 3}}
	if !slices.Equal(got, want) {
		t.Fatalf("usage = %+v, want %+v", got, want)
	}
	if total, _ := st.UsageBytes(ctx, alice.ID); total != 18 {
		t.Fatalf("UsageBytes = %d, want the sum 18", total)
	}
	if got, err := st.OwnedVaultUsage(ctx, ids.New()); err != nil || len(got) != 0 {
		t.Fatalf("unknown user = %+v, %v", got, err)
	}
}
