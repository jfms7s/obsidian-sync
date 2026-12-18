package auth

import (
	"context"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/ratelimit"
)

// LoginLimiter is a token bucket per key: Burst attempts, refilled at one
// attempt per Refill. The Service keeps two (see Options): one keyed by
// username and client address, one by username alone. Every attempt takes a
// token before the password is checked.
//
// At most maxTrackedKeys buckets are tracked; see ratelimit.Limiter for how
// the cap is kept without ever evicting a bucket that is still restricting
// (flooding throwaway usernames must not reset a victim's lockout). If no
// bucket can be evicted a new key is refused, so under such a flood unknown
// keys fail closed.
type LoginLimiter struct {
	l *ratelimit.Limiter

	// kept so tests can rebuild l with a lower cap
	burst  int
	refill time.Duration
	now    func() time.Time
}

const maxTrackedKeys = 10000

// NewLoginLimiter panics if burst < 1 or refill <= 0, either of which would
// disable or break limiting.
func NewLoginLimiter(burst int, refill time.Duration, now func() time.Time) *LoginLimiter {
	if burst < 1 || refill <= 0 {
		panic("auth: NewLoginLimiter needs burst >= 1 and refill > 0")
	}
	ll := &LoginLimiter{burst: burst, refill: refill, now: now}
	ll.l = ll.newLimiter(maxTrackedKeys)
	return ll
}

func (ll *LoginLimiter) newLimiter(maxKeys int) *ratelimit.Limiter {
	return ratelimit.New(ratelimit.Options{Burst: ll.burst, Interval: ll.refill, MaxKeys: maxKeys, Now: ll.now})
}

// Take consumes one attempt for key and reports whether one was available.
// Checking and consuming happen under one lock, so concurrent attempts can't
// all pass before any of them is counted.
func (ll *LoginLimiter) Take(key string) bool {
	ok, _ := ll.l.Take(key)
	return ok
}

// Reset forgets key, restoring its full burst.
func (ll *LoginLimiter) Reset(key string) { ll.l.Reset(key) }

// TakeWait is Take that, when no attempt is available, also returns how long
// until one will be.
func (ll *LoginLimiter) TakeWait(key string) (bool, time.Duration) {
	return ll.l.Take(key)
}

// wait reports how long until key has an attempt, without spending one.
func (ll *LoginLimiter) wait(key string) time.Duration { return ll.l.Wait(key) }

// refund gives back an attempt taken from key but not used.
func (ll *LoginLimiter) refund(key string) { ll.l.Refund(key) }

// tracks reports whether key has a bucket.
func (ll *LoginLimiter) tracks(key string) bool { return ll.l.Contains(key) }

// RateLimitedError is ErrRateLimited for a username whose attempt budget is
// spent, with the wait until its next attempt. errors.Is(err,
// ErrRateLimited) holds for it.
type RateLimitedError struct{ RetryAfter time.Duration }

func (e *RateLimitedError) Error() string { return ErrRateLimited.Error() }
func (e *RateLimitedError) Unwrap() error { return ErrRateLimited }

// LocalClient is the client address key of a password attempt whose context
// carries none: the admin CLI and other in-process callers. They share one
// bucket per username, so an attempt is never let through unlimited for
// lack of an address. Real keys are IP addresses or prefixes, never this.
const LocalClient = "local"

type clientAddrKey struct{}

// WithClientAddr returns ctx carrying addr, the caller's client address key
// (clientip.Resolver.Keys: an IPv4 address, or an IPv6 /56), for the login
// limiter. The API sets it for login and for authenticated requests.
func WithClientAddr(ctx context.Context, addr string) context.Context {
	return context.WithValue(ctx, clientAddrKey{}, addr)
}

// clientAddr is ctx's client address key, LocalClient if it has none.
func clientAddr(ctx context.Context) string {
	if addr, _ := ctx.Value(clientAddrKey{}).(string); addr != "" {
		return addr
	}
	return LocalClient
}

type sessionKey struct{}

// WithSession returns ctx carrying sess, the device session a request was
// authenticated with. Password re-checks by that session's user then spend
// the device's budget instead of the per-username ceiling (see
// Service.VerifyUserPassword). The API sets it for authenticated requests,
// from the session Authenticate returned for the same request.
func WithSession(ctx context.Context, sess Session) context.Context {
	return context.WithValue(ctx, sessionKey{}, sess)
}

// sessionFrom is ctx's device session, if it carries one.
func sessionFrom(ctx context.Context) (Session, bool) {
	sess, ok := ctx.Value(sessionKey{}).(Session)
	return sess, ok
}
