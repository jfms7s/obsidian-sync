package store_test

import (
	"bytes"
	"context"
	"errors"
	"path/filepath"
	"testing"

	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

func TestTOTPLifecycle(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	expectTOTPOffForNewUser(t, st, u.ID)

	codes := [][]byte{[]byte("h1"), []byte("h2"), []byte("h3")}
	noErr(t, st.EnableTOTP(ctx, u.ID, []byte("secret"), 100, codes))
	got, _ := st.TOTP(ctx, u.ID)
	if !bytes.Equal(got.Secret, []byte("secret")) || got.LastStep != 100 || got.RecoveryLeft != 3 {
		t.Fatalf("enabled = %+v", got)
	}

	expectTOTPSteps(t, st, u.ID)
	expectRecoveryCodes(t, st, u.ID)
	expectTOTPDisabled(t, st, u.ID)
}

// expectTOTPOffForNewUser checks that a new user has TOTP off, an unknown user
// is not found, and no step is accepted while TOTP is off.
func expectTOTPOffForNewUser(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	got, err := st.TOTP(ctx, userID)
	if err != nil || got.Secret != nil || got.PendingSecret != nil || got.LastStep != 0 || got.RecoveryLeft != 0 {
		t.Fatalf("new user = %+v, err %v; want TOTP off", got, err)
	}
	if _, err := st.TOTP(ctx, ids.New()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown user err = %v", err)
	}
	// Nothing to use while TOTP is off.
	if ok, _ := st.UseTOTPStep(ctx, userID, []byte("secret"), 5); ok {
		t.Fatal("a step was accepted with TOTP off")
	}
}

// expectTOTPSteps checks that a step is accepted only if it is newer than the
// last one used and checked against the account's current secret.
func expectTOTPSteps(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	for _, tc := range []struct {
		step int64
		ok   bool
	}{{100, false}, {99, false}, {101, true}, {101, false}, {103, true}} {
		if ok, err := st.UseTOTPStep(ctx, userID, []byte("secret"), tc.step); err != nil || ok != tc.ok {
			t.Fatalf("step %d: ok=%v err=%v, want %v", tc.step, ok, err, tc.ok)
		}
	}
	// A step checked against another secret (one replaced meanwhile) is not recorded.
	if ok, _ := st.UseTOTPStep(ctx, userID, []byte("old secret"), 200); ok {
		t.Fatal("a step was recorded for a secret that is no longer the account's")
	}
}

// expectRecoveryCode fails with msg unless using the code gives want.
func expectRecoveryCode(t *testing.T, st *store.Store, userID, code string, want bool, msg string) {
	t.Helper()
	if ok, _ := st.UseRecoveryCode(ctx, userID, []byte(code)); ok != want {
		t.Fatal(msg)
	}
}

// expectRecoveryCodes uses the recovery codes (h1 to h3) of a user and checks
// each is spent once and is not another user's.
func expectRecoveryCodes(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	expectRecoveryCode(t, st, userID, "h2", true, "unused recovery code refused")
	expectRecoveryCode(t, st, userID, "h2", false, "recovery code used twice")
	expectRecoveryCode(t, st, userID, "nope", false, "unknown recovery code accepted")
	other := storetest.SeedUser(t, st, "bob")
	expectRecoveryCode(t, st, other.ID, "h1", false, "alice's recovery code worked for bob")
	if got, _ := st.TOTP(ctx, userID); got.RecoveryLeft != 2 {
		t.Fatalf("recovery left = %d, want 2", got.RecoveryLeft)
	}
}

func expectTOTPDisabled(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	noErr(t, st.DisableTOTP(ctx, userID))
	got, _ := st.TOTP(ctx, userID)
	if got.Secret != nil || got.LastStep != 0 || got.RecoveryLeft != 0 {
		t.Fatalf("after disable = %+v", got)
	}
	expectRecoveryCode(t, st, userID, "h1", false, "a recovery code worked with TOTP off")
	if err := st.DisableTOTP(ctx, ids.New()); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("disable unknown user err = %v", err)
	}
}

func TestDeleteUserRemovesRecoveryCodes(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	if err := st.EnableTOTP(ctx, u.ID, []byte("secret"), 1, [][]byte{[]byte("h1")}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DeleteUser(ctx, u.ID); err != nil {
		t.Fatal(err)
	}
	if n := store.CountRows(t, st, "totp_recovery_codes"); n != 0 {
		t.Fatalf("%d recovery codes left after deleting the user", n)
	}
}

// The TOTP migration applies to a 0.1.x database with accounts in it, and a
// 0.1.x binary (which knows only migration 1) still starts on the result.
func TestTOTPMigrationOnAnOldDatabase(t *testing.T) {
	url := "file:" + filepath.Join(t.TempDir(), "meta.db")
	old, err := store.Open(context.Background(), store.Options{URL: url})
	if err != nil {
		t.Fatal(err)
	}
	if err := store.MigrateUpTo(ctx, old, 1); err != nil {
		t.Fatal(err)
	}
	if store.HasTable(t, old, "totp_recovery_codes") {
		t.Fatal("setup: migration 2 already applied")
	}
	u := storetest.SeedUser(t, old, "alice")
	old.Close()

	st, err := store.Open(context.Background(), store.Options{URL: url})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	if got, err := st.TOTP(ctx, u.ID); err != nil || got.Secret != nil {
		t.Fatalf("existing user after migration = %+v, err %v; want TOTP off", got, err)
	}
	if _, err := st.UserByUsername(ctx, "alice"); err != nil {
		t.Fatal(err)
	}
	// An older binary migrating again skips the version it does not know.
	if err := store.MigrateUpTo(ctx, st, 1); err != nil {
		t.Fatalf("0.1.x migrate on the new schema: %v", err)
	}
	storetest.SeedUser(t, st, "bob") // its INSERT still works
}

func TestTOTPEnrolment(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	expectPendingReplaced(t, st, u.ID)
	expectConfirmed(t, st, u.ID)
	expectTOTPOnChangesNothing(t, st, u.ID)
}

// expectPendingReplaced checks that a second begin replaces the first pending
// secret.
func expectPendingReplaced(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	if ok, err := st.SetPendingTOTP(ctx, userID, []byte("first")); !ok || err != nil {
		t.Fatalf("begin: %v %v", ok, err)
	}
	if ok, _ := st.SetPendingTOTP(ctx, userID, []byte("second")); !ok {
		t.Fatal("a second begin did not replace the first")
	}
	got, _ := st.TOTP(ctx, userID)
	if !bytes.Equal(got.PendingSecret, []byte("second")) || got.Secret != nil {
		t.Fatalf("pending = %+v", got)
	}
}

// expectConfirmed checks that confirming the replaced secret does nothing and
// confirming the pending one turns TOTP on.
func expectConfirmed(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	if ok, _ := st.ConfirmTOTP(ctx, userID, []byte("first"), 7, [][]byte{[]byte("x")}); ok {
		t.Fatal("a replaced pending secret was confirmed")
	}
	if ok, err := st.ConfirmTOTP(ctx, userID, []byte("second"), 7, [][]byte{[]byte("h1"), []byte("h2")}); !ok || err != nil {
		t.Fatalf("confirm: %v %v", ok, err)
	}
	got, _ := st.TOTP(ctx, userID)
	if !bytes.Equal(got.Secret, []byte("second")) || got.PendingSecret != nil || got.LastStep != 7 || got.RecoveryLeft != 2 {
		t.Fatalf("after confirm = %+v", got)
	}
}

// expectTOTPOnChangesNothing checks that, while TOTP is on, begin and confirm
// change nothing and recovery codes can be replaced, and that with TOTP off
// they cannot.
func expectTOTPOnChangesNothing(t *testing.T, st *store.Store, userID string) {
	t.Helper()
	if ok, _ := st.SetPendingTOTP(ctx, userID, []byte("third")); ok {
		t.Fatal("begin accepted while TOTP is on")
	}
	if ok, _ := st.ConfirmTOTP(ctx, userID, []byte("second"), 9, nil); ok {
		t.Fatal("confirm accepted while TOTP is on")
	}
	if ok, err := st.ReplaceRecoveryCodes(ctx, userID, [][]byte{[]byte("n1")}); !ok || err != nil {
		t.Fatalf("replace codes: %v %v", ok, err)
	}
	expectRecoveryCode(t, st, userID, "h1", false, "an old recovery code survived the replacement")
	expectRecoveryCode(t, st, userID, "n1", true, "the new recovery code was refused")
	_ = st.DisableTOTP(ctx, userID)
	if ok, _ := st.ReplaceRecoveryCodes(ctx, userID, [][]byte{[]byte("n2")}); ok {
		t.Fatal("recovery codes replaced with TOTP off")
	}
}

// An empty secret is refused before anything is stored, and an unknown
// account is not found.
func TestTOTPRejectsEmptySecretsAndUnknownUsers(t *testing.T) {
	st, _ := storetest.New(t)
	u := storetest.SeedUser(t, st, "alice")
	if err := st.EnableTOTP(ctx, u.ID, nil, 1, nil); !errors.Is(err, store.ErrInvalid) {
		t.Errorf("enable with an empty secret: err = %v, want ErrInvalid", err)
	}
	if ok, err := st.SetPendingTOTP(ctx, u.ID, []byte{}); ok || !errors.Is(err, store.ErrInvalid) {
		t.Errorf("begin with an empty secret: ok=%v err=%v, want ErrInvalid", ok, err)
	}
	if got, _ := st.TOTP(ctx, u.ID); got.Secret != nil || got.PendingSecret != nil {
		t.Errorf("state after refused calls = %+v, want TOTP off", got)
	}
	expectNotFound(t, st.EnableTOTP(ctx, ids.New(), []byte("s"), 1, nil), "enable for an unknown user")
	expectNotFound(t, st.DisableTOTP(ctx, ids.New()), "disable for an unknown user")
	if ok, err := st.SetPendingTOTP(ctx, ids.New(), []byte("s")); ok || err != nil {
		t.Errorf("begin for an unknown user: ok=%v err=%v, want false", ok, err)
	}
}
