package api_test

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/jfms7s/obsidian-sync/server/internal/apperr"
	obsyncv1 "github.com/jfms7s/obsidian-sync/server/internal/gen/obsync/v1"
)

// replacement is validBundle with new wrapped private keys, as after a
// passphrase change, authorized by password.
func replacement(password string) *obsyncv1.KeyBundle {
	kb := validBundle()
	kb.PassWrapped = []byte("rewrapped-by-new-passphrase")
	kb.RecoveryWrapped = []byte("rewrapped-by-recovery-key")
	kb.CurrentPassword = password
	return kb
}

// keysEnv logs alice in and uploads her first bundle.
func keysEnv(t *testing.T) (*testEnv, string) {
	t.Helper()
	e := newTestEnv(t)
	e.createUser("Alice", "correct horse")
	token, _ := e.login("alice", "correct horse")
	if status, apiErr := e.do("PUT", "/v1/keys", token, validBundle(), nil); status != http.StatusNoContent {
		t.Fatalf("first upload without a password = %d %v", status, apiErr)
	}
	return e, token
}

func (e *testEnv) wantStoredBundle(token string, want *obsyncv1.KeyBundle) {
	e.t.Helper()
	var got obsyncv1.KeyBundle
	if status, apiErr := e.do("GET", "/v1/keys", token, nil, &got); status != 200 {
		e.t.Fatalf("get = %d %v", status, apiErr)
	}
	if !proto.Equal(&got, want) {
		e.t.Fatalf("stored bundle = %v, want %v", &got, want)
	}
}

func TestFirstKeyUploadNeedsNoPassword(t *testing.T) {
	e, token := keysEnv(t)
	e.wantStoredBundle(token, validBundle())
}

func TestReplacingKeysWithoutPasswordIsRejected(t *testing.T) {
	e, token := keysEnv(t)
	status, apiErr := e.do("PUT", "/v1/keys", token, replacement(""), nil)
	wantErr(t, status, apiErr, http.StatusForbidden, apperr.WrongPassword)
	e.wantStoredBundle(token, validBundle())

	// Any difference from the stored bundle needs the password, however
	// small: here only the KDF parameters change.
	kb := validBundle()
	kb.PassParams.Iterations++
	status, apiErr = e.do("PUT", "/v1/keys", token, kb, nil)
	wantErr(t, status, apiErr, http.StatusForbidden, apperr.WrongPassword)
	e.wantStoredBundle(token, validBundle())
}

// A client retrying a first upload whose response was lost resends the very
// bundle already stored. That changes nothing, so it succeeds without the
// password, and without spending a password attempt even when one is sent.
func TestResendingIdenticalKeyBundleIsIdempotent(t *testing.T) {
	e, token := keysEnv(t)
	if status, apiErr := e.do("PUT", "/v1/keys", token, validBundle(), nil); status != http.StatusNoContent {
		t.Fatalf("identical resend without a password = %d %v", status, apiErr)
	}
	// Wrong passwords on identical resends are never checked: 5 of them
	// would otherwise exhaust alice's login budget.
	for i := 0; i < 5; i++ {
		kb := validBundle()
		kb.CurrentPassword = "guess"
		if status, apiErr := e.do("PUT", "/v1/keys", token, kb, nil); status != http.StatusNoContent {
			t.Fatalf("identical resend %d = %d %v", i, status, apiErr)
		}
	}
	for i := 0; i < 4; i++ {
		status, apiErr := e.do("POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "guess"}, nil)
		wantErr(t, status, apiErr, http.StatusUnauthorized, apperr.Unauthorized)
	}
	e.login("alice", "correct horse") // fails the test if rate limited
	e.wantStoredBundle(token, validBundle())
}

func TestReplacingKeysWithWrongPasswordIsRejectedAndCounted(t *testing.T) {
	e, token := keysEnv(t)
	status, apiErr := e.do("PUT", "/v1/keys", token, replacement("guess"), nil)
	wantErr(t, status, apiErr, http.StatusForbidden, apperr.WrongPassword)
	e.wantStoredBundle(token, validBundle())

	// The wrong guess spent one of the 5 login attempts: 4 more wrong
	// logins exhaust the budget, and then even the right password is
	// refused, by login and by PUT /v1/keys alike.
	for i := 0; i < 4; i++ {
		status, apiErr := e.do("POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "guess"}, nil)
		wantErr(t, status, apiErr, http.StatusUnauthorized, apperr.Unauthorized)
	}
	status, apiErr = e.do("POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "correct horse"}, nil)
	wantErr(t, status, apiErr, http.StatusTooManyRequests, apperr.RateLimited)
	status, apiErr = e.do("PUT", "/v1/keys", token, replacement("correct horse"), nil)
	wantErr(t, status, apiErr, http.StatusTooManyRequests, apperr.RateLimited)
	e.wantStoredBundle(token, validBundle())
}

func TestFailedLoginsLimitKeyReplacement(t *testing.T) {
	e, token := keysEnv(t)
	for i := 0; i < 5; i++ {
		_, _ = e.do("POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "ALICE", Password: "guess"}, nil)
	}
	status, apiErr := e.do("PUT", "/v1/keys", token, replacement("correct horse"), nil)
	wantErr(t, status, apiErr, http.StatusTooManyRequests, apperr.RateLimited)
	e.wantStoredBundle(token, validBundle())
}

func TestReplacingKeysWithRightPassword(t *testing.T) {
	e, token := keysEnv(t)
	if status, apiErr := e.do("PUT", "/v1/keys", token, replacement("correct horse"), nil); status != http.StatusNoContent {
		t.Fatalf("replace = %d %v", status, apiErr)
	}
	// The password is never stored or echoed back.
	want := replacement("")
	e.wantStoredBundle(token, want)

	// Public keys stay pinned even with the right password.
	changed := replacement("correct horse")
	changed.PublicSignKey = changed.PublicEncKey
	status, apiErr := e.do("PUT", "/v1/keys", token, changed, nil)
	wantErr(t, status, apiErr, http.StatusBadRequest, apperr.Invalid)
	e.wantStoredBundle(token, want)
}

func TestKeyReplacementPasswordIsCapped(t *testing.T) {
	e, token := keysEnv(t)
	status, apiErr := e.do("PUT", "/v1/keys", token, replacement(strings.Repeat("x", 1025)), nil)
	wantErr(t, status, apiErr, http.StatusBadRequest, apperr.Invalid)
}

// A device of another user is unaffected: its first upload needs no password.
func TestKeyBundlesArePerUser(t *testing.T) {
	e, _ := keysEnv(t)
	e.createUser("bob", "battery staple")
	bob, _ := e.login("bob", "battery staple")
	if status, apiErr := e.do("PUT", "/v1/keys", bob, validBundle(), nil); status != http.StatusNoContent {
		t.Fatalf("bob's first upload = %d %v", status, apiErr)
	}
}

// serveProto sends m to the handler directly, so the reply's headers can be
// checked. The request comes from httptest's default client address.
func (e *testEnv) serveProto(method, path, token string, m proto.Message) *httptest.ResponseRecorder {
	e.t.Helper()
	return e.serveProtoFrom("192.0.2.1:1234", method, path, token, m)
}

// serveProtoFrom is serveProto from the client address remoteAddr.
func (e *testEnv) serveProtoFrom(remoteAddr, method, path, token string, m proto.Message) *httptest.ResponseRecorder {
	e.t.Helper()
	body, err := proto.Marshal(m)
	if err != nil {
		e.t.Fatal(err)
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(body))
	r.RemoteAddr = remoteAddr
	r.Header.Set("Content-Type", "application/x-protobuf")
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	e.handler.ServeHTTP(w, r)
	return w
}

// A username locked out by failed guesses gets Retry-After with the wait for
// its next attempt (one per minute), at login and at PUT /v1/keys, from the
// address that spent it.
func TestLoginLockoutSetsRetryAfter(t *testing.T) {
	e, token := keysEnv(t)
	for i := 0; i < 5; i++ {
		_ = e.serveProto("POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "guess"})
	}
	wantLimited(t, e.serveProto("POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "correct horse"}), "60")
	e.clk.Advance(29500 * time.Millisecond)
	wantLimited(t, e.serveProto("PUT", "/v1/keys", token, replacement("correct horse")), "31")
	e.wantStoredBundle(token, validBundle())
}

// Failed logins from one client address lock that address out of the
// username, not the username: the owner still logs in and replaces the key
// bundle from another address.
func TestLoginLockoutIsPerClientAddress(t *testing.T) {
	e, token := keysEnv(t)
	const attacker, owner = "198.51.100.7:4000", "203.0.113.9:5000"
	for i := 0; i < 5; i++ {
		_ = e.serveProtoFrom(attacker, "POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "guess"})
	}
	wantLimited(t, e.serveProtoFrom(attacker, "POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "correct horse"}), "60")
	wantLimited(t, e.serveProtoFrom(attacker, "PUT", "/v1/keys", token, replacement("correct horse")), "60")
	if w := e.serveProtoFrom(owner, "POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "correct horse"}); w.Code != http.StatusOK {
		t.Fatalf("owner login from another address = %d %q", w.Code, w.Body.Bytes())
	}
	if w := e.serveProtoFrom(owner, "PUT", "/v1/keys", token, replacement("correct horse")); w.Code != http.StatusNoContent {
		t.Fatalf("key replacement from another address = %d %q", w.Code, w.Body.Bytes())
	}
}

// While the account's ceiling is spent by guesses from many addresses, a
// signed-in device still replaces its key bundle from an address that has
// never signed in: the re-check rides on the device's session, not the
// ceiling. A login from that address is still refused.
func TestKeyReplacementFromADeviceSkipsTheSpentCeiling(t *testing.T) {
	e, token := keysEnv(t)
	for i := 0; i < 50; i++ {
		addr := fmt.Sprintf("198.51.100.%d:4000", i/5)
		_ = e.serveProtoFrom(addr, "POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "guess"})
	}
	const roaming = "203.0.113.9:5000"
	if w := e.serveProtoFrom(roaming, "POST", "/v1/auth/login", "", &obsyncv1.LoginRequest{Username: "alice", Password: "correct horse"}); w.Code != http.StatusTooManyRequests {
		t.Fatalf("login from a new address with the ceiling spent = %d, want 429", w.Code)
	}
	if w := e.serveProtoFrom(roaming, "PUT", "/v1/keys", token, replacement("correct horse")); w.Code != http.StatusNoContent {
		t.Fatalf("key replacement from the device = %d %q", w.Code, w.Body.Bytes())
	}
}
