// Package auth logs devices in with a username and password and
// authenticates their bearer tokens.
package auth

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jfms7s/obsidian-sync/server/internal/apperr"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/limits"
	"github.com/jfms7s/obsidian-sync/server/internal/metrics"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
)

var (
	ErrInvalidCredentials = apperr.New(apperr.Unauthorized, "invalid username or password")
	ErrRateLimited        = apperr.New(apperr.RateLimited, "too many failed logins; try again later")
	ErrUnauthorized       = apperr.New(apperr.Unauthorized, "missing or unknown token")
	ErrDeviceRevoked      = apperr.New(apperr.DeviceRevoked, "this device has been revoked")
	ErrPasswordRequired   = apperr.New(apperr.WrongPassword, "the account password is required")
	ErrWrongPassword      = apperr.New(apperr.WrongPassword, "wrong account password")
	// ErrSecondFactorRequired answers a login with the right password and no
	// code for an account with TOTP on. It tells the caller the password was
	// right (the usual two-step form), so it counts as a failed attempt.
	ErrSecondFactorRequired = apperr.New(apperr.SecondFactorRequired, "enter the code from your authenticator app, or a recovery code")
)

// touchInterval bounds how often a device's last-seen time is written.
const touchInterval = time.Minute

type Store interface {
	UserByUsername(ctx context.Context, username string) (store.User, error)
	UserByID(ctx context.Context, id string) (store.User, error)
	CreateDevice(ctx context.Context, d store.Device, tokenHash []byte) error
	DeviceByTokenHash(ctx context.Context, tokenHash []byte) (store.Device, error)
	TouchDevice(ctx context.Context, deviceID string) error
	TOTP(ctx context.Context, userID string) (store.TOTPState, error)
	UseTOTPStep(ctx context.Context, userID string, secret []byte, step int64) (bool, error)
	UseRecoveryCode(ctx context.Context, userID string, hash []byte) (bool, error)
	SetPendingTOTP(ctx context.Context, userID string, secret []byte) (bool, error)
	ConfirmTOTP(ctx context.Context, userID string, pending []byte, step int64, recoveryHashes [][]byte) (bool, error)
	ReplaceRecoveryCodes(ctx context.Context, userID string, hashes [][]byte) (bool, error)
	DisableTOTP(ctx context.Context, userID string) error
}

type Session struct {
	UserID   string
	DeviceID string
}

// maxPasswordBytes bounds the input to a password check.
const maxPasswordBytes = limits.MaxPasswordBytes

// The two login budgets every password attempt spends from (see takeAttempt).
//
// The per-address budget, keyed by username and client address, is the tight
// one: 5 attempts, then one a minute. Guessing from one address stays as slow
// as it always was, and it locks out only that address.
//
// The ceiling, keyed by username alone, bounds guessing spread over many
// addresses: 50 attempts, then one every 30 seconds (120 an hour, 2,880 a
// day). Its rate is set against the per-address one. One address sustains 60
// attempts an hour, half the ceiling's refill, so it can never spend the
// ceiling alone; two only hold it level; spending it takes at least three
// addresses guessing at once (about ten to spend it at once). That is the
// lockout that remains: an attacker with that many addresses can keep a
// username's owner out, everywhere, for as long as the flood lasts. A
// smaller ceiling would bound guessing tighter but let fewer addresses
// lock the owner out; a single address used to be enough.
//
// A token refills every 30 s, so a ceiling bucket that one attempt touched is
// full again (and evictable) in 30 s: a flood of new usernames needs over
// 300 a second to hold the ceiling's maxTrackedKeys buckets, harder than the
// 167 a second the per-address limiter needs.
const (
	addrBurst     = 5
	addrRefill    = time.Minute
	ceilingBurst  = 50
	ceilingRefill = 30 * time.Second
)

type Options struct {
	Params Params // cost of the timing-equalising dummy hash; match real hashes. Zero = DefaultParams
	Now    func() time.Time
	// Limiter is the per-address budget, keyed by username and client
	// address; nil = 5 attempts, then one a minute.
	Limiter *LoginLimiter
	// Ceiling is the per-username budget across all addresses; nil = 50
	// attempts, then one every 30 seconds.
	Ceiling *LoginLimiter
	// MaxConcurrentVerifies bounds how many password checks (each allocating
	// Params.Memory) run at once. Zero = runtime.GOMAXPROCS(0).
	MaxConcurrentVerifies int
	// Metrics counts login results; nil records nothing.
	Metrics *metrics.Obsync
}

type Service struct {
	metrics   *metrics.Obsync
	st        Store
	now       func() time.Time
	limiter   *LoginLimiter // per username and client address
	ceiling   *LoginLimiter // per username
	dummyHash string
	verifying chan struct{}                                // semaphore around verify
	verify    func(password, encoded string) (bool, error) // VerifyPassword; replaced in tests
}

func NewService(st Store, opts Options) (*Service, error) {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.Limiter == nil {
		opts.Limiter = NewLoginLimiter(addrBurst, addrRefill, opts.Now)
	}
	if opts.Ceiling == nil {
		opts.Ceiling = NewLoginLimiter(ceilingBurst, ceilingRefill, opts.Now)
	}
	if opts.Params == (Params{}) {
		opts.Params = DefaultParams
	}
	if opts.MaxConcurrentVerifies <= 0 {
		opts.MaxConcurrentVerifies = runtime.GOMAXPROCS(0)
	}
	dummy, err := HashPassword("obsync-timing-dummy", opts.Params)
	if err != nil {
		return nil, fmt.Errorf("dummy hash: %w", err)
	}
	return &Service{st: st, now: opts.Now, limiter: opts.Limiter, ceiling: opts.Ceiling, dummyHash: dummy,
		verifying: make(chan struct{}, opts.MaxConcurrentVerifies), verify: VerifyPassword, metrics: opts.Metrics}, nil
}

// checkPassword runs verify once a semaphore slot is free. If ctx ends while
// waiting it gives up with ErrRateLimited: the server is saturated with checks.
func (s *Service) checkPassword(ctx context.Context, password, encoded string) (bool, error) {
	select {
	case s.verifying <- struct{}{}:
	case <-ctx.Done():
		return false, ErrRateLimited
	}
	defer func() { <-s.verifying }()
	return s.verify(password, encoded)
}

type LoginRequest struct {
	Username   string
	Password   string
	DeviceName string
	Platform   string
	// TOTPCode is the authenticator's code or a recovery code, for an
	// account with TOTP on; ignored otherwise.
	TOTPCode string
}

type LoginResult struct {
	Token  string
	Device store.Device
}

// limiterKey is the ceiling's key for a username, so every path that checks
// a user's password draws on the same budget.
func limiterKey(username string) string {
	return strings.ToLower(strings.TrimSpace(username))
}

// takeAttempt spends one password attempt for username from ctx's client
// address (LocalClient if it has none), before any password is checked. It
// returns the per-address key, which the caller resets on success, or a
// *RateLimitedError.
//
// The per-address budget is taken first, so an address refused there spends
// nothing from the ceiling: one address cannot drain it faster than its own
// budget allows. An attempt the ceiling then refuses gives its per-address
// token back, as it checks no password. Both are taken before the password
// is looked at and the refusal is the same whatever the password, so the
// right password cannot get past a spent ceiling and a refusal says nothing
// about it.
//
// A success resets the per-address bucket only, never the ceiling: only the
// owner can succeed, but resetting it would hand a distributed guesser a
// fresh 50 attempts each time the owner signs in, and it would not help the
// owner while the ceiling is spent (the attempt is refused before it can
// succeed). The ceiling refills fully in 25 minutes.
func (s *Service) takeAttempt(ctx context.Context, username string) (string, error) {
	name := limiterKey(username)
	// Usernames cannot contain spaces (ValidUsername), so the key is
	// unambiguous.
	key := name + " " + clientAddr(ctx)
	if ok, wait := s.limiter.TakeWait(key); !ok {
		return "", &RateLimitedError{RetryAfter: max(wait, s.ceiling.wait(name))}
	}
	if ok, wait := s.ceiling.TakeWait(name); !ok {
		s.limiter.refund(key)
		return "", &RateLimitedError{RetryAfter: wait}
	}
	return key, nil
}

func errPasswordTooLong() error {
	return apperr.New(apperr.Invalid, "password must be at most %d bytes", maxPasswordBytes)
}

func (s *Service) Login(ctx context.Context, req LoginRequest) (LoginResult, error) {
	res, err := s.login(ctx, req)
	switch {
	case err == nil:
		s.metrics.Login(metrics.LoginOK)
	case errors.Is(err, ErrRateLimited):
		s.metrics.Login(metrics.LoginLocked)
		s.metrics.RateLimited(metrics.LimiterLogin)
	default:
		s.metrics.Login(metrics.LoginFailed)
	}
	return res, err
}

func (s *Service) login(ctx context.Context, req LoginRequest) (LoginResult, error) {
	if len(req.Password) > maxPasswordBytes {
		return LoginResult{}, errPasswordTooLong()
	}
	// A name no account can have is refused before it becomes a limiter key,
	// so oversized or garbage names cannot fill the limiter. No password
	// check is spent on it: that it cannot exist is no secret, the rule is
	// public.
	if !ValidUsername(strings.TrimSpace(req.Username)) {
		return LoginResult{}, ErrInvalidCredentials
	}
	// Every attempt spends a token up front; only a successful login gives
	// the address's back. Lookup errors and corrupt hashes therefore count
	// too, and an unknown username spends exactly as a known one does.
	key, err := s.takeAttempt(ctx, req.Username)
	if err != nil {
		return LoginResult{}, err
	}
	user, err := s.userForLogin(ctx, req)
	if err != nil {
		return LoginResult{}, err
	}
	ok, err := s.verifyStoredPassword(ctx, req.Password, user.PasswordHash)
	if err != nil {
		return LoginResult{}, err
	}
	if !ok {
		return LoginResult{}, ErrInvalidCredentials
	}
	if err := s.requireSecondFactor(ctx, user.ID, req.TOTPCode); err != nil {
		return LoginResult{}, err
	}
	s.limiter.Reset(key)
	return s.openDevice(ctx, user.ID, req)
}

// userForLogin looks up the account req names. An unknown name spends the
// same time as a real check, so unknown usernames don't show, and then
// answers as a wrong password does.
func (s *Service) userForLogin(ctx context.Context, req LoginRequest) (store.User, error) {
	user, err := s.st.UserByUsername(ctx, strings.TrimSpace(req.Username))
	if errors.Is(err, store.ErrNotFound) {
		if _, err := s.checkPassword(ctx, req.Password, s.dummyHash); errors.Is(err, ErrRateLimited) {
			return store.User{}, err
		}
		return store.User{}, ErrInvalidCredentials
	}
	if err != nil {
		return store.User{}, fmt.Errorf("look up user: %w", err)
	}
	return user, nil
}

// verifyStoredPassword checks password against an account's stored hash.
// ErrRateLimited (the server is saturated) passes through; any other failure
// is an internal error, not a wrong password.
func (s *Service) verifyStoredPassword(ctx context.Context, password, encoded string) (bool, error) {
	ok, err := s.checkPassword(ctx, password, encoded)
	if errors.Is(err, ErrRateLimited) {
		return false, err
	}
	if err != nil {
		return false, fmt.Errorf("verify password: %w", err)
	}
	return ok, nil
}

// requireSecondFactor is the second factor of a login, asked only once the
// password is known right: a code sent with a wrong password is neither
// checked nor spent. Both failures give the same answer, and neither gives
// the attempt back.
func (s *Service) requireSecondFactor(ctx context.Context, userID, code string) error {
	totp, err := s.st.TOTP(ctx, userID)
	if err != nil {
		return fmt.Errorf("load second factor: %w", err)
	}
	if totp.Secret == nil {
		return nil
	}
	if strings.TrimSpace(code) == "" {
		return ErrSecondFactorRequired
	}
	ok, err := s.checkSecondFactor(ctx, userID, totp, code)
	if err != nil {
		return err
	}
	if !ok {
		return ErrInvalidCredentials
	}
	return nil
}

// openDevice registers the signed-in device and returns its token.
func (s *Service) openDevice(ctx context.Context, userID string, req LoginRequest) (LoginResult, error) {
	token, hash, err := NewToken()
	if err != nil {
		return LoginResult{}, err
	}
	dev := store.Device{
		ID:       ids.New(),
		UserID:   userID,
		Name:     clean(req.DeviceName, "unnamed device", 100),
		Platform: clean(req.Platform, "unknown", 32),
	}
	if err := s.st.CreateDevice(ctx, dev, hash); err != nil {
		return LoginResult{}, err
	}
	stored, err := s.st.DeviceByTokenHash(ctx, hash)
	if err != nil {
		return LoginResult{}, fmt.Errorf("read new device: %w", err)
	}
	return LoginResult{Token: token, Device: stored}, nil
}

// VerifyUserPassword checks the account password of an authenticated user,
// for actions a device token alone must not authorize. It shares Login's
// attempt budgets (per username and client address, and per username; see
// takeAttempt), verification semaphore and password cap, so guessing here
// costs the same as guessing at login. It returns nil,
// ErrPasswordRequired (empty password, no attempt spent), ErrWrongPassword,
// ErrRateLimited (a *RateLimitedError when a budget is spent),
// ErrUnauthorized (the user no longer exists) or an
// INVALID/internal error.
func (s *Service) VerifyUserPassword(ctx context.Context, userID, password string) error {
	if password == "" {
		return ErrPasswordRequired
	}
	if len(password) > maxPasswordBytes {
		return errPasswordTooLong()
	}
	user, err := s.st.UserByID(ctx, userID)
	if errors.Is(err, store.ErrNotFound) {
		return ErrUnauthorized
	}
	if err != nil {
		return fmt.Errorf("look up user: %w", err)
	}
	key, err := s.takeAttempt(ctx, user.Username)
	if err != nil {
		return err
	}
	ok, err := s.checkPassword(ctx, password, user.PasswordHash)
	if errors.Is(err, ErrRateLimited) {
		return err
	}
	if err != nil {
		return fmt.Errorf("verify password: %w", err)
	}
	if !ok {
		return ErrWrongPassword
	}
	s.limiter.Reset(key)
	return nil
}

func (s *Service) Authenticate(ctx context.Context, token string) (Session, error) {
	// A token NewToken cannot have produced is unknown without asking the
	// store, so junk tokens cost no database round trip.
	if !WellFormedToken(token) {
		return Session{}, ErrUnauthorized
	}
	dev, err := s.st.DeviceByTokenHash(ctx, HashToken(token))
	if errors.Is(err, store.ErrNotFound) {
		return Session{}, ErrUnauthorized
	}
	if err != nil {
		return Session{}, fmt.Errorf("look up device: %w", err)
	}
	if dev.Revoked() {
		return Session{}, ErrDeviceRevoked
	}
	if s.now().UnixMilli()-dev.LastSeenAtMs > touchInterval.Milliseconds() {
		// Best effort: last-seen is informational and must not reject a
		// valid token.
		_ = s.st.TouchDevice(ctx, dev.ID)
	}
	return Session{UserID: dev.UserID, DeviceID: dev.ID}, nil
}

// clean trims s, substitutes def when empty and truncates to max runes.
func clean(s, def string, max int) string {
	s = strings.TrimSpace(s)
	if s == "" {
		return def
	}
	if utf8.RuneCountInString(s) > max {
		s = string([]rune(s)[:max])
	}
	return s
}
