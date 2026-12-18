package auth_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/auth"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

// from returns ctx carrying addr as the caller's client address key.
func from(addr string) context.Context { return auth.WithClientAddr(ctx, addr) }

// Wrong passwords from one address use up that address's attempts at the
// username, not the username's: its owner still signs in from elsewhere.
func TestWrongPasswordsFromOneAddressDoNotLockOutAnother(t *testing.T) {
	svc, _, _ := newService(t)
	attacker, owner := from("198.51.100.7"), from("203.0.113.9")
	for i := 0; i < 5; i++ {
		if _, err := svc.Login(attacker, auth.LoginRequest{Username: "alice", Password: "guess"}); !errors.Is(err, auth.ErrInvalidCredentials) {
			t.Fatalf("guess %d: err = %v, want invalid credentials", i, err)
		}
	}
	if _, err := svc.Login(attacker, auth.LoginRequest{Username: "alice", Password: "correct horse"}); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("sixth attempt from the guessing address: err = %v, want rate limited", err)
	}
	if _, err := svc.Login(owner, auth.LoginRequest{Username: "ALICE", Password: "correct horse"}); err != nil {
		t.Fatalf("owner from another address: %v", err)
	}
}

func TestWrongPasswordsFromOneAddressDoNotBlockVerifyFromAnother(t *testing.T) {
	svc, st, _ := newService(t)
	id := aliceID(t, st)
	attacker, owner := from("198.51.100.7"), from("203.0.113.9")
	for i := 0; i < 5; i++ {
		_, _ = svc.Login(attacker, auth.LoginRequest{Username: "alice", Password: "guess"})
	}
	if err := svc.VerifyUserPassword(attacker, id, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("verify from the guessing address: err = %v, want rate limited", err)
	}
	if err := svc.VerifyUserPassword(owner, id, "correct horse"); err != nil {
		t.Fatalf("verify from another address: %v", err)
	}
	// And the other way round: wrong passwords re-entered on one device do
	// not block a login from another address.
	for i := 0; i < 5; i++ {
		_ = svc.VerifyUserPassword(attacker, id, "guess")
	}
	if _, err := svc.Login(owner, auth.LoginRequest{Username: "alice", Password: "correct horse"}); err != nil {
		t.Fatalf("login from another address: %v", err)
	}
}

// countingVerify wraps the real check, counting the calls.
func countingVerify(svc *auth.Service) *int {
	n := new(int)
	auth.SetVerify(svc, func(password, encoded string) (bool, error) {
		*n++
		return auth.VerifyPassword(password, encoded)
	})
	return n
}

// Guesses spread over many addresses meet the per-username ceiling. Once it
// is spent, even the right password from a fresh address is refused without
// a password check, so the refusal says nothing about the password.
func TestFailuresFromManyAddressesHitTheUsernameCeiling(t *testing.T) {
	svc, _, _ := newService(t)
	checks := countingVerify(svc)
	const ceiling = 50 // the default: auth.Options.Ceiling
	for i := 0; i < ceiling; i++ {
		addr := from(fmt.Sprintf("198.51.100.%d", i/5))
		if _, err := svc.Login(addr, auth.LoginRequest{Username: "alice", Password: "guess"}); !errors.Is(err, auth.ErrInvalidCredentials) {
			t.Fatalf("guess %d: err = %v, want invalid credentials", i, err)
		}
	}
	before := *checks
	_, err := svc.Login(from("203.0.113.9"), auth.LoginRequest{Username: "alice", Password: "correct horse"})
	var rl *auth.RateLimitedError
	if !errors.As(err, &rl) || rl.RetryAfter <= 0 {
		t.Fatalf("right password from a fresh address: err = %#v, want a rate limit with a wait", err)
	}
	if *checks != before {
		t.Fatal("a password was checked after the ceiling was spent")
	}
}

func TestFailuresFromManyAddressesHitTheCeilingForVerify(t *testing.T) {
	svc, st, _ := newService(t)
	id := aliceID(t, st)
	checks := countingVerify(svc)
	for i := 0; i < 50; i++ {
		_ = svc.VerifyUserPassword(from(fmt.Sprintf("198.51.100.%d", i/5)), id, "guess")
	}
	before := *checks
	if err := svc.VerifyUserPassword(from("203.0.113.9"), id, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("verify from a fresh address: err = %v, want rate limited", err)
	}
	if *checks != before {
		t.Fatal("a password was checked after the ceiling was spent")
	}
	// Login and VerifyUserPassword spend one ceiling.
	if _, err := svc.Login(from("203.0.113.10"), auth.LoginRequest{Username: "alice", Password: "correct horse"}); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("login after verify spent the ceiling: err = %v, want rate limited", err)
	}
}

// One address guessing as fast as its own budget allows (one a minute) can
// never spend the ceiling: taking it needs several addresses at once.
func TestOneAddressAloneCannotSpendTheCeiling(t *testing.T) {
	svc, _, clk := newService(t)
	attacker := from("198.51.100.7")
	for minute := 0; minute < 6*60; minute++ {
		_, _ = svc.Login(attacker, auth.LoginRequest{Username: "alice", Password: "guess"})
		clk.Advance(time.Minute)
	}
	if _, err := svc.Login(from("203.0.113.9"), auth.LoginRequest{Username: "alice", Password: "correct horse"}); err != nil {
		t.Fatalf("owner after six hours of one address guessing: %v", err)
	}
}

// An attempt the ceiling refuses checks no password, so it gives the
// address's attempt back.
func TestCeilingRefusalDoesNotSpendTheAddressBudget(t *testing.T) {
	st, clk := storetest.New(t)
	seedAlice(t, st, mustHash(t, "correct horse"))
	svc := newServiceWith(t, st, auth.Options{Params: auth.FastParams, Now: clk.Now,
		Limiter: auth.NewLoginLimiter(5, time.Hour, clk.Now),
		Ceiling: auth.NewLoginLimiter(1, time.Minute, clk.Now)})
	_, _ = svc.Login(from("198.51.100.7"), auth.LoginRequest{Username: "alice", Password: "guess"})
	owner := from("203.0.113.9")
	for i := 0; i < 5; i++ {
		if _, err := svc.Login(owner, auth.LoginRequest{Username: "alice", Password: "correct horse"}); !errors.Is(err, auth.ErrRateLimited) {
			t.Fatalf("attempt %d with the ceiling spent: err = %v, want rate limited", i, err)
		}
	}
	clk.Advance(time.Minute)
	if _, err := svc.Login(owner, auth.LoginRequest{Username: "alice", Password: "correct horse"}); err != nil {
		t.Fatalf("owner once the ceiling refilled: %v", err)
	}
}

// A success gives back the address's attempts but not the ceiling's: the
// owner signing in must not hand a distributed guesser a fresh ceiling.
func TestSuccessDoesNotResetTheCeiling(t *testing.T) {
	st, clk := storetest.New(t)
	seedAlice(t, st, mustHash(t, "correct horse"))
	svc := newServiceWith(t, st, auth.Options{Params: auth.FastParams, Now: clk.Now,
		Ceiling: auth.NewLoginLimiter(3, time.Hour, clk.Now)})
	_, _ = svc.Login(from("198.51.100.7"), auth.LoginRequest{Username: "alice", Password: "guess"})
	_, _ = svc.Login(from("198.51.100.8"), auth.LoginRequest{Username: "alice", Password: "guess"})
	if _, err := svc.Login(from("203.0.113.9"), auth.LoginRequest{Username: "alice", Password: "correct horse"}); err != nil {
		t.Fatalf("owner: %v", err)
	}
	// From another address: the owner's is now known and skips the ceiling.
	if _, err := svc.Login(from("203.0.113.10"), auth.LoginRequest{Username: "alice", Password: "correct horse"}); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("after the ceiling's three attempts: err = %v, want rate limited", err)
	}
}

// Cycling usernames and addresses does not grow either limiter past its cap.
func TestLoginLimitersStayBounded(t *testing.T) {
	st, clk := storetest.New(t)
	seedAlice(t, st, mustHash(t, "correct horse"))
	perAddr := auth.NewLoginLimiter(5, time.Minute, clk.Now)
	ceiling := auth.NewLoginLimiter(50, 30*time.Second, clk.Now)
	auth.SetMaxTrackedKeys(perAddr, 16)
	auth.SetMaxTrackedKeys(ceiling, 16)
	svc := newServiceWith(t, st, auth.Options{Params: auth.FastParams, Now: clk.Now, Limiter: perAddr, Ceiling: ceiling})
	for u := 0; u < 20; u++ {
		for a := 0; a < 20; a++ {
			_, _ = svc.Login(from(fmt.Sprintf("198.51.100.%d", a)), auth.LoginRequest{Username: fmt.Sprintf("user%d", u), Password: "x"})
			clk.Advance(time.Second)
		}
	}
	if n := auth.TrackedKeys(perAddr); n > 16 {
		t.Fatalf("per-address limiter tracks %d keys, cap 16", n)
	}
	if n := auth.TrackedKeys(ceiling); n > 16 {
		t.Fatalf("ceiling tracks %d keys, cap 16", n)
	}
}

// A caller with no client address (the admin CLI, internal callers) is
// limited as one fixed address, never skipped.
func TestNoClientAddressFallsBackToLocal(t *testing.T) {
	st, clk := storetest.New(t)
	seedAlice(t, st, mustHash(t, "correct horse"))
	lim := auth.NewLoginLimiter(5, time.Minute, clk.Now)
	svc := newServiceWith(t, st, auth.Options{Params: auth.FastParams, Now: clk.Now, Limiter: lim})
	id := aliceID(t, st)
	for i := 0; i < 3; i++ {
		_, _ = svc.Login(ctx, auth.LoginRequest{Username: "alice", Password: "guess"})
	}
	_ = svc.VerifyUserPassword(from(""), id, "guess")
	_, _ = svc.Login(from(auth.LocalClient), auth.LoginRequest{Username: "alice", Password: "guess"})
	if !auth.Tracks(lim, "alice "+auth.LocalClient) {
		t.Fatalf("no bucket for alice at %q", auth.LocalClient)
	}
	if _, err := svc.Login(ctx, auth.LoginRequest{Username: "alice", Password: "correct horse"}); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("sixth attempt without an address: err = %v, want rate limited", err)
	}
	if err := svc.VerifyUserPassword(ctx, id, "correct horse"); !errors.Is(err, auth.ErrRateLimited) {
		t.Fatalf("verify without an address: err = %v, want rate limited", err)
	}
	if _, err := svc.Login(from("203.0.113.9"), auth.LoginRequest{Username: "alice", Password: "correct horse"}); err != nil {
		t.Fatalf("a real address is a separate bucket: %v", err)
	}
}
