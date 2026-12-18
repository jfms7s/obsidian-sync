package auth_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/auth"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

// The per-username ceiling bounds guessing spread over many addresses, but
// a handful of addresses can keep it spent. Two ways past it are left for
// the owner: an address that signed in to the account recently, and a
// password re-check sent with a valid device session.

// spendCeiling spends username's ceiling with wrong guesses from many
// addresses, five each (each address's own budget), until a fresh address
// is refused.
func spendCeiling(t *testing.T, svc *auth.Service, username string) {
	t.Helper()
	for i := 0; i < 60; i++ {
		addr := from(fmt.Sprintf("198.51.100.%d", i/5))
		_, err := svc.Login(addr, auth.LoginRequest{Username: username, Password: "guess"})
		if errors.Is(err, auth.ErrRateLimited) {
			break
		}
		if !errors.Is(err, auth.ErrInvalidCredentials) {
			t.Fatalf("guess %d: err = %v, want invalid credentials", i, err)
		}
	}
	if _, err := svc.Login(from("192.0.2.200"), auth.LoginRequest{Username: username, Password: "guess"}); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("ceiling not spent: err = %v", err)
	}
}

func loginFrom(svc *auth.Service, addr context.Context, password string) (auth.LoginResult, error) {
	return svc.Login(addr, auth.LoginRequest{Username: "alice", Password: password, DeviceName: "d"})
}

func TestKnownAddressSkipsTheSpentCeiling(t *testing.T) {
	svc, _, clk := newService(t)
	home := from("203.0.113.9")
	if _, err := loginFrom(svc, home, "correct horse"); err != nil {
		t.Fatal(err)
	}
	clk.Advance(29 * 24 * time.Hour)
	spendCeiling(t, svc, "alice")
	if _, err := loginFrom(svc, home, "correct horse"); err != nil {
		t.Fatalf("owner from an address that signed in 29 days ago: %v", err)
	}
	if _, err := loginFrom(svc, from("203.0.113.10"), "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("owner from a new address: err = %v, want rate limited", err)
	}
}

func TestKnownAddressIsForgottenAfter30Days(t *testing.T) {
	svc, _, clk := newService(t)
	home := from("203.0.113.9")
	if _, err := loginFrom(svc, home, "correct horse"); err != nil {
		t.Fatal(err)
	}
	clk.Advance(30*24*time.Hour + time.Second)
	spendCeiling(t, svc, "alice")
	if _, err := loginFrom(svc, home, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("address last signed in over 30 days ago: err = %v, want rate limited", err)
	}
}

// A known address skips only the ceiling: its own budget still applies, and
// guessing from it checks no more passwords than from any other address.
func TestKnownAddressKeepsItsOwnBudget(t *testing.T) {
	svc, _, _ := newService(t)
	home := from("203.0.113.9")
	if _, err := loginFrom(svc, home, "correct horse"); err != nil {
		t.Fatal(err)
	}
	spendCeiling(t, svc, "alice")
	checks := countingVerify(svc)
	for i := 0; i < 5; i++ {
		if _, err := loginFrom(svc, home, "guess"); !errors.Is(err, auth.ErrInvalidCredentials) {
			t.Fatalf("guess %d from the known address: err = %v, want invalid credentials", i, err)
		}
	}
	if _, err := loginFrom(svc, home, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("sixth attempt from the known address: err = %v, want rate limited", err)
	}
	if *checks != 5 {
		t.Fatalf("%d password checks, want 5", *checks)
	}
}

// Only a sign-in that passed in full makes an address known: a wrong
// password does not, and neither does the right one without its code.
func TestOnlyASuccessfulSignInMakesAnAddressKnown(t *testing.T) {
	svc, st, clk := newService(t)
	withTOTP(t, st)
	wrong, noCode := from("203.0.113.9"), from("203.0.113.10")
	_, _ = loginFrom(svc, wrong, "guess")
	if _, err := loginFrom(svc, noCode, "correct horse"); !errors.Is(err, auth.ErrSecondFactorRequired) {
		t.Fatalf("right password without a code: err = %v", err)
	}
	spendCeiling(t, svc, "alice")
	for name, addr := range map[string]context.Context{"wrong password": wrong, "no code": noCode} {
		_, err := svc.Login(addr, auth.LoginRequest{Username: "alice", Password: "correct horse", TOTPCode: codeAt(clk)})
		if !errors.Is(err, auth.ErrRateLimited) {
			t.Fatalf("address with only a %s: err = %v, want rate limited", name, err)
		}
	}
}

// A password re-check that passed makes its address known too.
func TestVerifySuccessMakesTheAddressKnown(t *testing.T) {
	svc, st, _ := newService(t)
	home := from("203.0.113.9")
	if err := svc.VerifyUserPassword(home, aliceID(t, st), "correct horse"); err != nil {
		t.Fatal(err)
	}
	spendCeiling(t, svc, "alice")
	if _, err := loginFrom(svc, home, "correct horse"); err != nil {
		t.Fatalf("login from an address whose re-check passed: %v", err)
	}
}

// Knowing an address is per account: signing in to one does not let the
// address past another account's ceiling.
func TestKnownAddressIsPerAccount(t *testing.T) {
	svc, st, _ := newService(t)
	hash := mustHash(t, "battery staple")
	if err := st.CreateUser(ctx, store.User{ID: ids.New(), Username: "bob", PasswordHash: hash, QuotaBytes: 1}); err != nil {
		t.Fatal(err)
	}
	shared := from("203.0.113.9")
	if _, err := loginFrom(svc, shared, "correct horse"); err != nil {
		t.Fatal(err)
	}
	spendCeiling(t, svc, "bob")
	if _, err := svc.Login(shared, auth.LoginRequest{Username: "bob", Password: "battery staple"}); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("bob from alice's address: err = %v, want rate limited", err)
	}
}

// Callers without an address (the admin CLI) share one key, so it is never
// remembered as a known address.
func TestLocalClientIsNeverKnown(t *testing.T) {
	svc, _, _ := newService(t)
	if _, err := loginFrom(svc, ctx, "correct horse"); err != nil {
		t.Fatal(err)
	}
	spendCeiling(t, svc, "alice")
	if _, err := loginFrom(svc, ctx, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("login without an address: err = %v, want rate limited", err)
	}
}

// withDevice signs alice in from an address of its own and returns ctx at
// addr carrying that device's session.
func withDevice(t *testing.T, svc *auth.Service, addr string) (context.Context, auth.Session) {
	t.Helper()
	res, err := loginFrom(svc, from("192.0.2.77"), "correct horse")
	if err != nil {
		t.Fatal(err)
	}
	sess := auth.Session{UserID: res.Device.UserID, DeviceID: res.Device.ID}
	return auth.WithSession(from(addr), sess), sess
}

// A re-check from a signed-in device uses the device's budget instead of the
// ceiling, so it works from any address while the ceiling is spent.
func TestRecheckFromADeviceSkipsTheSpentCeiling(t *testing.T) {
	svc, st, _ := newService(t)
	id := aliceID(t, st)
	device, _ := withDevice(t, svc, "203.0.113.50")
	spendCeiling(t, svc, "alice")
	if err := svc.VerifyUserPassword(device, id, "correct horse"); err != nil {
		t.Fatalf("re-check from a signed-in device: %v", err)
	}
	if err := svc.VerifyUserPassword(from("203.0.113.51"), id, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("re-check without a session: err = %v, want rate limited", err)
	}
}

// Confirming a TOTP set-up checks only a code, and it is a re-check from a
// device too.
func TestTOTPConfirmFromADeviceSkipsTheSpentCeiling(t *testing.T) {
	svc, st, _ := newService(t)
	id := aliceID(t, st)
	device, _ := withDevice(t, svc, "203.0.113.50")
	if _, err := svc.BeginTOTP(device, id, "correct horse"); err != nil {
		t.Fatal(err)
	}
	spendCeiling(t, svc, "alice")
	if _, err := svc.ConfirmTOTP(device, id, "000000x"); !errors.Is(err, auth.ErrWrongCode) {
		t.Fatalf("confirm from a signed-in device: err = %v, want wrong code", err)
	}
}

// One device's re-checks are capped across all addresses: a stolen device
// token used from many addresses gets 10 guesses, then one every 2 minutes.
// Another device of the account is unaffected.
func TestDeviceBudgetCapsRechecksAcrossAddresses(t *testing.T) {
	svc, st, clk := newService(t)
	id := aliceID(t, st)
	_, stolen := withDevice(t, svc, "203.0.113.50")
	other, _ := withDevice(t, svc, "203.0.113.60")
	at := func(i int) context.Context {
		return auth.WithSession(from(fmt.Sprintf("198.51.100.%d", i)), stolen)
	}
	for i := 0; i < 10; i++ {
		if err := svc.VerifyUserPassword(at(i), id, "guess"); !errors.Is(err, auth.ErrWrongPassword) {
			t.Fatalf("guess %d: err = %v, want wrong password", i, err)
		}
	}
	checks := countingVerify(svc)
	err := svc.VerifyUserPassword(at(10), id, "correct horse")
	var rl *auth.RateLimitedError
	if !errors.As(err, &rl) || rl.RetryAfter != 2*time.Minute {
		t.Fatalf("eleventh re-check on the device: err = %#v, want a 2 minute wait", err)
	}
	if *checks != 0 {
		t.Fatal("a password was checked after the device's budget was spent")
	}
	if err := svc.VerifyUserPassword(other, id, "correct horse"); err != nil {
		t.Fatalf("re-check from another device: %v", err)
	}
	clk.Advance(2 * time.Minute)
	if err := svc.VerifyUserPassword(at(11), id, "correct horse"); err != nil {
		t.Fatalf("re-check once the device's budget refilled: %v", err)
	}
}

// A session that is not the account's own is ignored: the re-check spends
// from the ceiling as any other.
func TestSessionOfAnotherAccountUsesTheCeiling(t *testing.T) {
	svc, st, _ := newService(t)
	id := aliceID(t, st)
	spendCeiling(t, svc, "alice")
	foreign := auth.WithSession(from("203.0.113.50"), auth.Session{UserID: "someone-else", DeviceID: "dev"})
	if err := svc.VerifyUserPassword(foreign, id, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("re-check with another account's session: err = %v, want rate limited", err)
	}
}

// A device the per-device table cannot take on (every bucket still
// restricting) falls back to the ceiling: filling that table with devices
// of one's own account leaves no one worse off than the ceiling did.
func TestFullDeviceTableFallsBackToTheCeiling(t *testing.T) {
	st, clk := storetest.New(t)
	seedAlice(t, st, mustHash(t, "correct horse"))
	devices := auth.NewLoginLimiter(10, 2*time.Minute, clk.Now)
	auth.SetMaxTrackedKeys(devices, 1)
	svc := newServiceWith(t, st, auth.Options{Params: auth.FastParams, Now: clk.Now, Devices: devices})
	id := aliceID(t, st)
	filler, _ := withDevice(t, svc, "203.0.113.40")
	if err := svc.VerifyUserPassword(filler, id, "guess"); !errors.Is(err, auth.ErrWrongPassword) {
		t.Fatalf("filler guess: err = %v", err)
	}
	device, _ := withDevice(t, svc, "203.0.113.50")
	if err := svc.VerifyUserPassword(device, id, "correct horse"); err != nil {
		t.Fatalf("re-check with the ceiling unspent: %v", err)
	}
	spendCeiling(t, svc, "alice")
	if err := svc.VerifyUserPassword(device, id, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("re-check with the device table full and the ceiling spent: err = %v, want rate limited", err)
	}
}

// A re-check that passes restores the device's budget, as a success restores
// the address's.
func TestRecheckSuccessRestoresTheDeviceBudget(t *testing.T) {
	svc, st, _ := newService(t)
	id := aliceID(t, st)
	_, sess := withDevice(t, svc, "203.0.113.50")
	at := func(i int) context.Context {
		return auth.WithSession(from(fmt.Sprintf("198.51.100.%d", i)), sess)
	}
	for i := 0; i < 9; i++ {
		_ = svc.VerifyUserPassword(at(i), id, "guess")
	}
	if err := svc.VerifyUserPassword(at(9), id, "correct horse"); err != nil {
		t.Fatal(err)
	}
	for i := 10; i < 20; i++ {
		if err := svc.VerifyUserPassword(at(i), id, "guess"); !errors.Is(err, auth.ErrWrongPassword) {
			t.Fatalf("guess %d after a success: err = %v, want wrong password", i, err)
		}
	}
}
