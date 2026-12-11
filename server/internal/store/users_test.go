package store_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

var ctx = context.Background()

func TestCreateAndFindUserCaseInsensitively(t *testing.T) {
	st, clk := storetest.New(t)
	u := store.User{ID: ids.New(), Username: "Alice", PasswordHash: "h", QuotaBytes: 100}
	if err := st.CreateUser(ctx, u); err != nil {
		t.Fatal(err)
	}
	got, err := st.UserByUsername(ctx, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != u.ID || got.Username != "Alice" || got.QuotaBytes != 100 || got.CreatedAtMs != clk.Now().UnixMilli() {
		t.Fatalf("got %+v", got)
	}
	if err := st.CreateUser(ctx, store.User{ID: ids.New(), Username: "ALICE", PasswordHash: "h", QuotaBytes: 1}); !errors.Is(err, store.ErrExists) {
		t.Fatalf("duplicate username err = %v, want ErrExists", err)
	}
}

func TestUserNotFound(t *testing.T) {
	st, _ := storetest.New(t)
	if _, err := st.UserByUsername(ctx, "nobody"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("err = %v", err)
	}
	if _, err := st.UserByID(ctx, ids.New()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("err = %v", err)
	}
	if err := st.SetPassword(ctx, ids.New(), "x"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("err = %v", err)
	}
}

func TestSetPasswordAndListUsers(t *testing.T) {
	st, _ := storetest.New(t)
	bob := storetest.SeedUser(t, st, "bob")
	storetest.SeedUser(t, st, "alice")
	if err := st.SetPassword(ctx, bob.ID, "new-hash"); err != nil {
		t.Fatal(err)
	}
	got, _ := st.UserByID(ctx, bob.ID)
	if got.PasswordHash != "new-hash" {
		t.Fatalf("hash = %q", got.PasswordHash)
	}
	users, err := st.ListUsers(ctx)
	if err != nil || len(users) != 2 || users[0].Username != "alice" {
		t.Fatalf("users = %+v, err = %v", users, err)
	}
}

func TestDeviceLifecycle(t *testing.T) {
	st, clk := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	hash := bytes.Repeat([]byte{9}, 32)
	dev := store.Device{ID: ids.New(), UserID: alice.ID, Name: "laptop", Platform: "linux"}
	noErr(t, st.CreateDevice(ctx, dev, hash))
	got, err := st.DeviceByTokenHash(ctx, hash)
	if err != nil || got.ID != dev.ID || got.Revoked() || got.LastSeenAtMs != clk.Now().UnixMilli() {
		t.Fatalf("got %+v, err %v", got, err)
	}
	_, err = st.DeviceByTokenHash(ctx, bytes.Repeat([]byte{8}, 32))
	expectNotFound(t, err, "unknown hash")

	clk.Advance(time.Hour)
	noErr(t, st.TouchDevice(ctx, dev.ID))
	if got, _ := st.DeviceByTokenHash(ctx, hash); got.LastSeenAtMs != clk.Now().UnixMilli() {
		t.Fatalf("last seen not updated: %+v", got)
	}

	expectNotFound(t, st.RevokeDevice(ctx, bob.ID, dev.ID), "revoking another user's device")
	noErr(t, st.RevokeDevice(ctx, alice.ID, dev.ID))
	if got, _ := st.DeviceByTokenHash(ctx, hash); !got.Revoked() {
		t.Fatal("device not revoked")
	}
	expectOneRevokedDevice(t, st, alice.ID)
}

func expectOneRevokedDevice(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	devices, err := st.ListDevices(ctx, userID)
	if err != nil || len(devices) != 1 || !devices[0].Revoked() {
		t.Fatalf("devices = %+v, err %v", devices, err)
	}
}

func TestKeyBundle(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	if _, err := st.KeyBundle(ctx, u.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("err = %v", err)
	}
	enc, sign := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
	if err := st.PutKeyBundle(ctx, u.ID, store.KeyBundle{PublicEncKey: enc, PublicSignKey: sign, Bundle: []byte("v1")}); err != nil {
		t.Fatal(err)
	}
	if err := st.PutKeyBundle(ctx, u.ID, store.KeyBundle{PublicEncKey: enc, PublicSignKey: sign, Bundle: []byte("v2")}); err != nil {
		t.Fatalf("re-wrapping with the same public keys must succeed: %v", err)
	}
	got, err := st.KeyBundle(ctx, u.ID)
	if err != nil || string(got.Bundle) != "v2" {
		t.Fatalf("got %+v, err %v", got, err)
	}
	err = st.PutKeyBundle(ctx, u.ID, store.KeyBundle{PublicEncKey: bytes.Repeat([]byte{3}, 32), PublicSignKey: sign, Bundle: []byte("v3")})
	if !errors.Is(err, store.ErrKeyMismatch) {
		t.Fatalf("changed public key err = %v, want ErrKeyMismatch", err)
	}
}

func TestPutKeyBundleRejectsBadPublicKeys(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	good := bytes.Repeat([]byte{1}, 32)
	for name, kb := range map[string]store.KeyBundle{
		"empty enc":  {PublicEncKey: nil, PublicSignKey: good, Bundle: []byte("b")},
		"short enc":  {PublicEncKey: good[:31], PublicSignKey: good, Bundle: []byte("b")},
		"long sign":  {PublicEncKey: good, PublicSignKey: append(bytes.Clone(good), 0), Bundle: []byte("b")},
		"empty sign": {PublicEncKey: good, PublicSignKey: []byte{}, Bundle: []byte("b")},
	} {
		if err := st.PutKeyBundle(ctx, u.ID, kb); !errors.Is(err, store.ErrInvalid) {
			t.Errorf("%s: err = %v, want ErrInvalid", name, err)
		}
	}
	if _, err := st.KeyBundle(ctx, u.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("a rejected bundle was stored: err = %v", err)
	}
}

// Two servers (or two stores on one file) racing to store a user's first
// bundle: the same keys both succeed, different keys yield ErrKeyMismatch.
func TestPutKeyBundleConcurrentFirstUpload(t *testing.T) {
	for i := 0; i < 5; i++ {
		path := filepath.Join(t.TempDir(), "meta.db")
		a := openFile(t, path)
		noErr(t, a.Migrate(ctx))
		b := openFile(t, path)
		u := storetest.SeedUser(t, a, "alice")

		enc, sign := bytes.Repeat([]byte{1}, 32), bytes.Repeat([]byte{2}, 32)
		other := bytes.Repeat([]byte{3}, 32)
		bundles := []store.KeyBundle{
			{PublicEncKey: enc, PublicSignKey: sign, Bundle: []byte("a")},
			{PublicEncKey: enc, PublicSignKey: sign, Bundle: []byte("b")},
			{PublicEncKey: other, PublicSignKey: sign, Bundle: []byte("c")},
		}
		errs := putBundlesConcurrently(u.ID, []*store.Store{a, b, a}, bundles)
		got, err := a.KeyBundle(ctx, u.ID)
		if err != nil {
			t.Fatal(err)
		}
		expectBundleErrs(t, i, errs, bundles, got)
	}
}

// putBundlesConcurrently stores bundles[j] through stores[j], all at once, and
// returns what each put returned.
func putBundlesConcurrently(userID string, stores []*store.Store, bundles []store.KeyBundle) []error {
	errs := make([]error, len(bundles))
	var wg sync.WaitGroup
	for j := range bundles {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs[j] = stores[j].PutKeyBundle(ctx, userID, bundles[j])
		}()
	}
	wg.Wait()
	return errs
}

// expectBundleErrs checks that a put with the stored public keys succeeded and
// one with other keys got ErrKeyMismatch; round names the round in failures.
func expectBundleErrs(t *testing.T, round int, errs []error, bundles []store.KeyBundle, got store.KeyBundle) {
	t.Helper()
	for j, err := range errs {
		sameAsStored := bytes.Equal(bundles[j].PublicEncKey, got.PublicEncKey)
		switch {
		case sameAsStored && err != nil:
			t.Fatalf("round %d: put %d with the stored keys: %v", round, j, err)
		case !sameAsStored && !errors.Is(err, store.ErrKeyMismatch):
			t.Fatalf("round %d: put %d with other keys: err = %v, want ErrKeyMismatch", round, j, err)
		}
	}
}

func TestRevokeAllDevices(t *testing.T) {
	st, _ := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	for i, u := range []store.User{alice, alice, alice, bob} {
		dev := store.Device{ID: ids.New(), UserID: u.ID, Name: "d", Platform: "p"}
		noErr(t, st.CreateDevice(ctx, dev, bytes.Repeat([]byte{byte(i + 1)}, 32)))
	}
	devices, _ := st.ListDevices(ctx, alice.ID)
	noErr(t, st.RevokeDevice(ctx, alice.ID, devices[0].ID))
	n, err := st.RevokeAllDevices(ctx, alice.ID)
	if err != nil || n != 2 {
		t.Fatalf("revoked %d, err %v; want the 2 still active", n, err)
	}
	expectAllRevoked(t, st, alice.ID)
	if bobs, _ := st.ListDevices(ctx, bob.ID); bobs[0].Revoked() {
		t.Fatal("another user's device was revoked")
	}
	if n, err := st.RevokeAllDevices(ctx, alice.ID); err != nil || n != 0 {
		t.Fatalf("second revoke-all = %d, err %v; want 0", n, err)
	}
}

func expectAllRevoked(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	devices, _ := st.ListDevices(ctx, userID)
	for _, d := range devices {
		if !d.Revoked() {
			t.Fatalf("device %s still active", d.ID)
		}
	}
}

func TestUserFootprint(t *testing.T) {
	st, _ := storetest.New(t)
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	if err := st.CreateDevice(ctx, store.Device{ID: ids.New(), UserID: alice.ID, Name: "d", Platform: "p"}, bytes.Repeat([]byte{1}, 32)); err != nil {
		t.Fatal(err)
	}
	for _, u := range []store.User{alice, alice, bob} {
		v := storetest.SeedVault(t, st, u.ID)
		storetest.SeedChunk(t, st, v.ID, storetest.ChunkID(1), 10)
		storetest.MustCommit(t, st, storetest.NewVersion(v.ID, storetest.FileID(1), nil, storetest.ChunkID(1)))
	}
	fp, err := st.UserFootprint(ctx, alice.ID)
	if err != nil {
		t.Fatal(err)
	}
	if fp != (store.Footprint{Devices: 1, Vaults: 2, Versions: 2, Blobs: 2}) {
		t.Fatalf("footprint = %+v", fp)
	}
}

// A device id or token hash is never reused: a second device with either
// is refused with ErrExists and the first device is unchanged.
func TestCreateDeviceRejectsDuplicates(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	hash := bytes.Repeat([]byte{9}, 32)
	dev := store.Device{ID: ids.New(), UserID: u.ID, Name: "laptop"}
	noErr(t, st.CreateDevice(ctx, dev, hash))
	for name, d := range map[string]struct {
		dev  store.Device
		hash []byte
	}{
		"same token": {store.Device{ID: ids.New(), UserID: u.ID, Name: "phone"}, hash},
		"same id":    {store.Device{ID: dev.ID, UserID: u.ID, Name: "phone"}, bytes.Repeat([]byte{7}, 32)},
	} {
		if err := st.CreateDevice(ctx, d.dev, d.hash); !errors.Is(err, store.ErrExists) {
			t.Errorf("%s: err = %v, want ErrExists", name, err)
		}
	}
	devices, err := st.ListDevices(ctx, u.ID)
	if err != nil || len(devices) != 1 || devices[0].Name != "laptop" {
		t.Fatalf("devices = %+v, err %v; want only the laptop", devices, err)
	}
}

// ServerStats counts users, vaults, devices that are not revoked, and the
// bytes stored over every vault.
func TestServerStats(t *testing.T) {
	st, _ := storetest.New(t)
	empty, err := st.ServerStats(ctx)
	if err != nil || empty != (store.ServerStats{}) {
		t.Fatalf("empty stats = %+v, err %v", empty, err)
	}
	alice := storetest.SeedUser(t, st, "alice")
	bob := storetest.SeedUser(t, st, "bob")
	for i, u := range []store.User{alice, bob} {
		v := storetest.SeedVault(t, st, u.ID)
		storetest.SeedChunk(t, st, v.ID, storetest.ChunkID(1), int64(10*(i+1)))
	}
	for i, userID := range []string{alice.ID, alice.ID, bob.ID} {
		noErr(t, st.CreateDevice(ctx, store.Device{ID: fmt.Sprint("d", i), UserID: userID}, []byte{byte(i)}))
	}
	noErr(t, st.RevokeDevice(ctx, alice.ID, "d0"))
	got, err := st.ServerStats(ctx)
	if want := (store.ServerStats{Users: 2, Vaults: 2, DevicesActive: 2, StorageUsedBytes: 30}); err != nil || got != want {
		t.Fatalf("stats = %+v, err %v; want %+v", got, err, want)
	}
}
