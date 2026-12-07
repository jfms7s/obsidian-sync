package hub_test

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"

	"github.com/jfms7s/obsidian-sync/server/internal/apperr"
	"github.com/jfms7s/obsidian-sync/server/internal/auth"
	"github.com/jfms7s/obsidian-sync/server/internal/bus"
	"github.com/jfms7s/obsidian-sync/server/internal/hub"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/vaultsvc"
)

// The tests in this file run the hub inside a synctest bubble, where time is
// fake and only moves while every goroutine is blocked, so a frame can arrive
// exactly one interval after the previous check. The hub reads the wall
// clock, so this is the only way to reach the boundaries. A real socket never
// counts as blocked, so the client reaches the hub over net.Pipe.

// pipeListener is an in-memory net.Listener; dial hands it the server end of
// a new net.Pipe.
type pipeListener struct {
	conns     chan net.Conn
	done      chan struct{}
	closeOnce sync.Once
}

func newPipeListener() *pipeListener {
	return &pipeListener{conns: make(chan net.Conn), done: make(chan struct{})}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.closeOnce.Do(func() { close(l.done) })
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr{} }

func (l *pipeListener) dial(ctx context.Context, _, _ string) (net.Conn, error) {
	client, server := net.Pipe()
	select {
	case l.conns <- server:
		return client, nil
	case <-l.done:
		return nil, net.ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return "pipe" }

// fakeAuth accepts one token until the device is revoked.
type fakeAuth struct{ revoked atomic.Bool }

const fakeToken = "token"

func (a *fakeAuth) Authenticate(_ context.Context, token string) (auth.Session, error) {
	if token != fakeToken {
		return auth.Session{}, auth.ErrUnauthorized
	}
	if a.revoked.Load() {
		return auth.Session{}, auth.ErrDeviceRevoked
	}
	return auth.Session{UserID: "user", DeviceID: "device"}, nil
}

// fakeVaults grants read access to every vault until it is revoked.
type fakeVaults struct {
	mu      sync.Mutex
	revoked map[string]bool
}

func (v *fakeVaults) Authorize(_ context.Context, _, vaultID string, _ vaultsvc.Action) (store.Vault, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.revoked[vaultID] {
		return store.Vault{}, apperr.ErrVaultNotFound
	}
	return store.Vault{ID: vaultID}, nil
}

func (v *fakeVaults) revoke(vaultID string) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.revoked[vaultID] = true
}

type bubble struct {
	auth   *fakeAuth
	vaults *fakeVaults
	conn   *websocket.Conn
}

// inBubble runs f inside a synctest bubble with a hub serving one
// authenticated socket, and shuts everything down when f returns.
func inBubble(t *testing.T, opts hub.Options, f func(t *testing.T, b *bubble)) {
	synctest.Test(t, func(t *testing.T) {
		b := &bubble{auth: &fakeAuth{}, vaults: &fakeVaults{revoked: map[string]bool{}}}
		h := hub.New(b.auth, b.vaults, bus.NewMemory(), slog.New(slog.NewTextHandler(io.Discard, nil)), opts)
		l := newPipeListener()
		srv := &http.Server{Handler: h, ReadHeaderTimeout: time.Minute}
		served := make(chan struct{})
		go func() {
			defer close(served)
			_ = srv.Serve(l)
		}()
		tr := &http.Transport{DialContext: l.dial}
		c, _, err := websocket.Dial(ctx, "ws://hub.test/", &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}})
		if err != nil {
			t.Fatal(err)
		}
		send(t, c, authFrame(fakeToken))
		if f := recv(t, c); f.GetAuthOk().GetDeviceId() != "device" {
			t.Fatalf("auth reply = %v", f)
		}
		b.conn = c

		f(t, b)

		c.CloseNow()
		_ = srv.Close()
		<-served
		h.Wait()
		tr.CloseIdleConnections()
	})
}

// The token is rechecked once TokenRecheckInterval has passed, the interval
// itself included: a device revoked in the meantime is cut off by a frame
// sent exactly one interval after the last check.
func TestTokenRecheckedAtExactlyTheInterval(t *testing.T) {
	const interval = 5 * time.Second
	opts := hub.Options{TokenRecheckInterval: interval, MembershipRecheckInterval: time.Hour, IdleTimeout: time.Hour}
	inBubble(t, opts, func(t *testing.T, b *bubble) {
		b.auth.revoked.Store(true)
		time.Sleep(interval - time.Nanosecond)
		expectPongNext(t, b.conn, 1) // not yet rechecked
		time.Sleep(time.Nanosecond)
		send(t, b.conn, pingFrame(2))
		if f := recv(t, b.conn); f.GetError().GetCode() != apperr.DeviceRevoked {
			t.Fatalf("frame = %v, want DEVICE_REVOKED at exactly the interval", f)
		}
	})
}

// A Subscribe sent exactly MinSubscribeInterval after the previous one is
// accepted; one sent a nanosecond sooner is refused.
func TestSubscribeAllowedAtExactlyTheInterval(t *testing.T) {
	const interval = time.Second
	opts := hub.Options{MinSubscribeInterval: interval, TokenRecheckInterval: time.Hour, MembershipRecheckInterval: time.Hour,
		IdleTimeout: time.Hour}
	inBubble(t, opts, func(t *testing.T, b *bubble) {
		vault := ids.New()
		send(t, b.conn, subscribeFrame(vault))
		if n := recv(t, b.conn).GetNotify(); n.GetVaultId() != vault {
			t.Fatalf("initial notify = %v", n)
		}
		time.Sleep(interval)
		send(t, b.conn, subscribeFrame(vault))
		if n := recv(t, b.conn).GetNotify(); n.GetVaultId() != vault {
			t.Fatalf("re-subscribe at exactly the interval: got %v, want a notify", n)
		}
		time.Sleep(interval - time.Nanosecond)
		send(t, b.conn, subscribeFrame(vault))
		if f := recv(t, b.conn); f.GetError().GetCode() != apperr.RateLimited {
			t.Fatalf("frame = %v, want RATE_LIMITED just inside the interval", f)
		}
	})
}

// Membership is rechecked on the first Ping at least MembershipRecheckInterval
// after the last recheck, the interval itself included, so a removed member's
// subscription is dropped then.
func TestMembershipRecheckedAtExactlyTheInterval(t *testing.T) {
	const interval = 15 * time.Second
	opts := hub.Options{MembershipRecheckInterval: interval, TokenRecheckInterval: time.Hour, IdleTimeout: time.Hour}
	inBubble(t, opts, func(t *testing.T, b *bubble) {
		vault := ids.New()
		send(t, b.conn, subscribeFrame(vault))
		if n := recv(t, b.conn).GetNotify(); n.GetVaultId() != vault {
			t.Fatalf("initial notify = %v", n)
		}
		expectPongNext(t, b.conn, 1) // the first recheck
		b.vaults.revoke(vault)
		time.Sleep(interval - time.Nanosecond)
		expectPongNext(t, b.conn, 2) // not yet rechecked
		time.Sleep(time.Nanosecond)
		send(t, b.conn, pingFrame(3))
		if f := recv(t, b.conn).GetError(); f.GetCode() != apperr.VaultNotFound {
			t.Fatalf("frame = %v, want VAULT_NOT_FOUND at exactly the interval", f)
		}
		if f := recv(t, b.conn); f.GetPong().GetNonce() != 3 {
			t.Fatalf("frame = %v, want pong 3", f)
		}
	})
}
