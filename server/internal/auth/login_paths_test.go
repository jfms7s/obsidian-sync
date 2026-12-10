package auth_test

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/apperr"
	"github.com/jfms7s/obsidian-sync/server/internal/auth"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

var errBoom = errors.New("boom")

// faultyStore fails the store calls whose error field is set, so the error
// branches of login and the second-factor checks can be reached.
type faultyStore struct {
	*store.Store
	userByUsername, totp, useTOTPStep, createDevice, deviceByHash error
	// failUserByIDOn fails the nth (1-based) UserByID call; 0 never.
	failUserByIDOn int32
	userByIDCalls  atomic.Int32
}

func (f *faultyStore) UserByUsername(c context.Context, u string) (store.User, error) {
	if f.userByUsername != nil {
		return store.User{}, f.userByUsername
	}
	return f.Store.UserByUsername(c, u)
}

func (f *faultyStore) UserByID(c context.Context, id string) (store.User, error) {
	if n := f.userByIDCalls.Add(1); f.failUserByIDOn == n {
		return store.User{}, errBoom
	}
	return f.Store.UserByID(c, id)
}

func (f *faultyStore) TOTP(c context.Context, id string) (store.TOTPState, error) {
	if f.totp != nil {
		return store.TOTPState{}, f.totp
	}
	return f.Store.TOTP(c, id)
}

func (f *faultyStore) UseTOTPStep(c context.Context, id string, secret []byte, step int64) (bool, error) {
	if f.useTOTPStep != nil {
		return false, f.useTOTPStep
	}
	return f.Store.UseTOTPStep(c, id, secret, step)
}

func (f *faultyStore) CreateDevice(c context.Context, d store.Device, h []byte) error {
	if f.createDevice != nil {
		return f.createDevice
	}
	return f.Store.CreateDevice(c, d, h)
}

func (f *faultyStore) DeviceByTokenHash(c context.Context, h []byte) (store.Device, error) {
	if f.deviceByHash != nil {
		return store.Device{}, f.deviceByHash
	}
	return f.Store.DeviceByTokenHash(c, h)
}

// faultyService is newService over a faultyStore, with verify replaced by
// one that records the hashes it is asked to check.
type faultyService struct {
	svc    *auth.Service
	st     *store.Store
	fs     *faultyStore
	clk    *storetest.Clock
	hashes *[]string
	verify *func(password, encoded string) (bool, error)
}

func newFaultyService(t *testing.T) *faultyService {
	t.Helper()
	st, clk := storetest.New(t)
	seedAlice(t, st, mustHash(t, "correct horse"))
	fs := &faultyStore{Store: st}
	svc := newServiceWith(t, fs, auth.Options{Params: auth.FastParams, Now: clk.Now})
	f := &faultyService{svc: svc, st: st, fs: fs, clk: clk, hashes: new([]string), verify: new(func(string, string) (bool, error))}
	*f.verify = auth.VerifyPassword
	auth.SetVerify(svc, func(password, encoded string) (bool, error) {
		*f.hashes = append(*f.hashes, encoded)
		return (*f.verify)(password, encoded)
	})
	return f
}

func (f *faultyService) login(username, password, code string) (auth.LoginResult, error) {
	return f.svc.Login(ctx, auth.LoginRequest{Username: username, Password: password, TOTPCode: code, DeviceName: "d"})
}

// wantErrIs fails unless err wraps want; wantErrText unless it carries text.
func wantErrIs(t *testing.T, err, want error) {
	t.Helper()
	if !errors.Is(err, want) {
		t.Fatalf("err = %v, want %v", err, want)
	}
}

func wantErrText(t *testing.T, err error, text string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), text) || errors.Is(err, auth.ErrInvalidCredentials) {
		t.Fatalf("err = %v, want an error with %q that is not invalid credentials", err, text)
	}
}

// An unknown name checks the dummy hash, so it costs a hash like a real one,
// and answers like a wrong password.
func TestLoginUnknownUserChecksTheDummyHash(t *testing.T) {
	f := newFaultyService(t)
	_, err := f.login("nobody", "x", "")
	wantErrIs(t, err, auth.ErrInvalidCredentials)
	if len(*f.hashes) != 1 || !strings.HasPrefix((*f.hashes)[0], "$argon2id$") {
		t.Fatalf("verified hashes = %v, want exactly the dummy hash", *f.hashes)
	}
	// A failure of the dummy check itself is not told apart from a wrong password.
	*f.verify = func(string, string) (bool, error) { return true, errBoom }
	_, err = f.login("nobody", "x", "")
	wantErrIs(t, err, auth.ErrInvalidCredentials)
	// A saturated server is told, though.
	*f.verify = func(string, string) (bool, error) { return false, auth.ErrRateLimited }
	_, err = f.login("nobody", "x", "")
	wantErrIs(t, err, auth.ErrRateLimited)
}

func TestLoginStoreAndVerifyFailures(t *testing.T) {
	for _, tc := range []struct {
		name string
		set  func(f *faultyService)
		text string
		is   error
	}{
		{"user lookup", func(f *faultyService) { f.fs.userByUsername = errBoom }, "look up user", errBoom},
		{"verify", func(f *faultyService) { *f.verify = func(string, string) (bool, error) { return true, errBoom } }, "verify password", errBoom},
		{"saturated", func(f *faultyService) {
			*f.verify = func(string, string) (bool, error) { return false, auth.ErrRateLimited }
		}, "", auth.ErrRateLimited},
		{"second factor state", func(f *faultyService) { f.fs.totp = errBoom }, "load second factor", errBoom},
		{"create device", func(f *faultyService) { f.fs.createDevice = errBoom }, "", errBoom},
		{"read device", func(f *faultyService) { f.fs.deviceByHash = errBoom }, "read new device", errBoom},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFaultyService(t)
			tc.set(f)
			res, err := f.login("alice", "correct horse", "")
			wantErrIs(t, err, tc.is)
			if tc.text != "" {
				wantErrText(t, err, tc.text)
			}
			if res != (auth.LoginResult{}) {
				t.Fatalf("result = %+v, want empty", res)
			}
		})
	}
}

// A store failure while spending the code is an error, not a wrong code, and
// the attempt is not given back.
func TestLoginSecondFactorStoreFailureKeepsTheAttemptSpent(t *testing.T) {
	f := newFaultyService(t)
	withTOTP(t, f.st)
	f.fs.useTOTPStep = errBoom
	for i := 0; i < 5; i++ {
		_, err := f.login("alice", "correct horse", codeAt(f.clk))
		wantErrText(t, err, "record totp step")
	}
	f.fs.useTOTPStep = nil
	_, err := f.login("alice", "correct horse", codeAt(f.clk))
	wantErrIs(t, err, auth.ErrRateLimited)
}

// A wrong password never reaches the second factor: the code is neither
// checked nor spent, whatever it is.
func TestLoginWrongPasswordDoesNotSpendTheCode(t *testing.T) {
	f := newFaultyService(t)
	withTOTP(t, f.st)
	f.fs.useTOTPStep = errBoom // would surface if the code were spent
	_, err := f.login("alice", "nope", codeAt(f.clk))
	wantErrIs(t, err, auth.ErrInvalidCredentials)
	f.fs.useTOTPStep = nil
	if _, err := f.login("alice", "correct horse", codeAt(f.clk)); err != nil {
		t.Fatalf("the code was spent by a wrong-password login: %v", err)
	}
}

// A successful login gives its attempt back. (That a failed second factor
// does not is pinned by TestSecondFactorFailuresCountTowardLockout and
// TestLoginSecondFactorStoreFailureKeepsTheAttemptSpent.)
func TestLoginSuccessGivesTheAttemptBack(t *testing.T) {
	f := newFaultyService(t)
	for i := 0; i < 12; i++ {
		if i%2 == 0 {
			_, _ = f.login("alice", "nope", "")
		}
		if _, err := f.login("alice", "correct horse", ""); err != nil {
			t.Fatalf("login %d: %v", i, err)
		}
	}
}

func TestSecondFactorOnlyLoginBranches(t *testing.T) {
	f := newFaultyService(t)
	withTOTP(t, f.st)
	// Whitespace only counts as no code.
	_, err := f.login("alice", "correct horse", "   ")
	wantErrIs(t, err, auth.ErrSecondFactorRequired)
	// Padded names reach the same account.
	if _, err := f.login(" Alice ", "correct horse", codeAt(f.clk)); err != nil {
		t.Fatalf("padded username: %v", err)
	}
}

// DisableTOTP runs verifyBothFactors, so it stands for every caller of it.
type factorCase struct {
	name     string
	password string
	code     func(f *faultyService) string
	set      func(f *faultyService, userID *string)
	want     error // matched with errors.Is when set
	invalid  bool  // an INVALID error, when want and text are unset
	text     string
}

// check fails unless err is the error the case expects.
func (tc factorCase) check(t *testing.T, err error) {
	t.Helper()
	switch {
	case tc.want != nil:
		wantErrIs(t, err, tc.want)
	case tc.text != "":
		if err == nil || !strings.Contains(err.Error(), tc.text) {
			t.Fatalf("err = %v, want %q", err, tc.text)
		}
	case apperr.CodeOf(err) != apperr.Invalid || !tc.invalid:
		t.Fatalf("err = %v, want an INVALID error", err)
	}
}

func TestVerifyBothFactorsBranches(t *testing.T) {
	for _, tc := range []factorCase{
		{name: "no password", password: "", want: auth.ErrPasswordRequired},
		{name: "overlong password", password: strings.Repeat("x", 1025), invalid: true},
		{name: "unknown user", password: "correct horse", set: func(_ *faultyService, id *string) { *id = ids.New() }, want: auth.ErrUnauthorized},
		{name: "user lookup", password: "correct horse", set: func(f *faultyService, _ *string) { f.fs.failUserByIDOn = 1 }, text: "look up user"},
		{name: "second user lookup", password: "correct horse", set: func(f *faultyService, _ *string) { f.fs.failUserByIDOn = 2 }, text: "look up user"},
		{name: "totp state", password: "correct horse", set: func(f *faultyService, _ *string) { f.fs.totp = errBoom }, want: errBoom},
		{name: "totp off", password: "correct horse", set: func(f *faultyService, _ *string) {
			if err := f.st.DisableTOTP(ctx, aliceID(t, f.st)); err != nil {
				t.Fatal(err)
			}
		}, invalid: true},
		{name: "wrong password", password: "nope", want: auth.ErrWrongPassword},
		{name: "verify error", password: "correct horse", set: func(f *faultyService, _ *string) {
			*f.verify = func(string, string) (bool, error) { return true, errBoom }
		}, text: "verify password"},
		{name: "saturated", password: "correct horse", set: func(f *faultyService, _ *string) {
			*f.verify = func(string, string) (bool, error) { return false, auth.ErrRateLimited }
		}, want: auth.ErrRateLimited},
		{name: "no code", password: "correct horse", code: func(*faultyService) string { return "" }, want: auth.ErrCodeRequired},
		{name: "wrong code", password: "correct horse", code: func(*faultyService) string { return "000000" }, want: auth.ErrWrongCode},
		{name: "code store failure", password: "correct horse", set: func(f *faultyService, _ *string) { f.fs.useTOTPStep = errBoom }, text: "record totp step"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFaultyService(t)
			withTOTP(t, f.st)
			id := aliceID(t, f.st)
			if tc.set != nil {
				tc.set(f, &id)
			}
			code := codeAt(f.clk)
			if tc.code != nil {
				code = tc.code(f)
			}
			err := f.svc.DisableTOTP(ctx, id, tc.password, code)
			tc.check(t, err)
			if err != nil && !strings.Contains(tc.name, "off") && !f.stillOn(t) {
				t.Fatal("a refused disable turned TOTP off")
			}
		})
	}
}

func (f *faultyService) stillOn(t *testing.T) bool {
	t.Helper()
	s, err := f.st.TOTP(ctx, aliceID(t, f.st))
	if err != nil {
		t.Fatal(err)
	}
	return s.Secret != nil
}

// Each check spends one attempt from the login budget; only passing both
// factors gives it back.
func TestVerifyBothFactorsAttemptAccounting(t *testing.T) {
	f := newFaultyService(t)
	withTOTP(t, f.st)
	id := aliceID(t, f.st)
	// Passing, repeatedly: never limited, because each success resets.
	for i := 0; i < 8; i++ {
		f.clk.Advance(30 * time.Second)
		if _, err := f.svc.NewRecoveryCodes(ctx, id, "correct horse", codeAt(f.clk)); err != nil {
			t.Fatalf("pass %d: %v", i, err)
		}
	}
	// Failing: a wrong code, then the same password with the right one
	// still counts.
	for i := 0; i < 5; i++ {
		_, err := f.svc.NewRecoveryCodes(ctx, id, "correct horse", "000000")
		wantErrIs(t, err, auth.ErrWrongCode)
	}
	_, err := f.svc.NewRecoveryCodes(ctx, id, "correct horse", codeAt(f.clk))
	wantErrIs(t, err, auth.ErrRateLimited)
}

// A refused password never reaches the code: it is not spent.
func TestVerifyBothFactorsWrongPasswordDoesNotSpendTheCode(t *testing.T) {
	f := newFaultyService(t)
	withTOTP(t, f.st)
	id := aliceID(t, f.st)
	f.fs.useTOTPStep = errBoom
	err := f.svc.DisableTOTP(ctx, id, "nope", codeAt(f.clk))
	wantErrIs(t, err, auth.ErrWrongPassword)
	f.fs.useTOTPStep = nil
	if err := f.svc.DisableTOTP(ctx, id, "correct horse", codeAt(f.clk)); err != nil {
		t.Fatal(err)
	}
}
