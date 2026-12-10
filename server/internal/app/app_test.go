package app_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	"github.com/jfms7s/obsidian-sync/server/internal/admin"
	"github.com/jfms7s/obsidian-sync/server/internal/app"
	"github.com/jfms7s/obsidian-sync/server/internal/auth"
	"github.com/jfms7s/obsidian-sync/server/internal/config"
	obsyncv1 "github.com/jfms7s/obsidian-sync/server/internal/gen/obsync/v1"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/jobs"
)

// TestEndToEnd drives a real server over TCP: an admin creates a user, a
// device logs in, sets up keys and a vault, uploads and commits a chunk,
// sees the WebSocket notification, pulls the change, and finally the server
// shuts down promptly while the WebSocket is still open.
func TestEndToEnd(t *testing.T) {
	a, cfg := buildWith(t, nil)
	createUser(t, a, cfg, "alice", "correct horse")
	ln, stop, done := startServe(t, a, nil)
	c := &client{t: t, base: "http://" + ln.Addr().String()}

	var login obsyncv1.LoginResponse
	c.call("POST", "/v1/auth/login", &obsyncv1.LoginRequest{Username: "alice", Password: "correct horse", DeviceName: "e2e"}, &login, 200)
	c.token = login.Token
	vaultID := setUpKeysAndVault(c)

	ws := subscribeWS(t, ln.Addr().String(), c.token, vaultID)
	defer ws.CloseNow()

	commitOneChunk(c, vaultID)
	if n := wsRecv(t, ws).GetNotify(); n.GetSeq() != 1 {
		t.Fatalf("live notify = %v", n)
	}
	var changes obsyncv1.ChangesResponse
	c.call("GET", "/v1/vaults/"+vaultID+"/changes?since=0", nil, &changes, 200)
	if len(changes.Versions) != 1 {
		t.Fatalf("changes = %v", &changes)
	}
	c.raw("GET", "/healthz", nil, 200)
	c.raw("GET", "/readyz", nil, 200)

	stop()
	expectServeReturns(t, done, 5*time.Second, "server did not shut down while a WebSocket was open")
}

// createUser makes a user through the admin command.
func createUser(t *testing.T, a *app.App, cfg config.Config, username, password string) {
	t.Helper()
	err := admin.Run(context.Background(), []string{"user", "create", "--username", username}, admin.Deps{
		Store: a.Store, Blobs: a.Blobs, DefaultQuotaBytes: cfg.DefaultQuotaBytes, Params: auth.FastParams,
		Stdin: strings.NewReader(password + "\n"), Stdout: io.Discard,
	})
	if err != nil {
		t.Fatal(err)
	}
}

// startServe serves a on a fresh loopback listener (and metricsLn, if given)
// until stop is called; done receives Serve's result.
func startServe(t *testing.T, a *app.App, metricsLn net.Listener) (ln net.Listener, stop context.CancelFunc, done chan error) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done = make(chan error, 1)
	go func() { done <- a.ServeWithMetrics(ctx, ln, metricsLn) }()
	return ln, stop, done
}

// expectServeReturns fails unless Serve returned nil within d.
func expectServeReturns(t *testing.T, done <-chan error, d time.Duration, timeoutMsg string) {
	t.Helper()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("serve: %v", err)
		}
	case <-time.After(d):
		t.Fatal(timeoutMsg)
	}
}

// setUpKeysAndVault uploads a key bundle and creates a vault, returning its id.
func setUpKeysAndVault(c *client) string {
	c.call("PUT", "/v1/keys", &obsyncv1.KeyBundle{
		PublicEncKey: bytes.Repeat([]byte{1}, 32), PublicSignKey: bytes.Repeat([]byte{2}, 32),
		PassSalt: bytes.Repeat([]byte{3}, 16), PassParams: &obsyncv1.Argon2Params{MemoryKib: 19456, Iterations: 2, Parallelism: 1},
		PassWrapped: []byte("p"), RecoveryWrapped: []byte("r"),
	}, nil, 204)
	vaultID := ids.New()
	c.call("POST", "/v1/vaults", &obsyncv1.CreateVaultRequest{VaultId: vaultID, EncName: []byte("n"),
		Keys: []*obsyncv1.VaultKey{{Epoch: 0, SealedKey: []byte("a")}, {Epoch: 1, SealedKey: []byte("b")}}}, nil, 201)
	return vaultID
}

// subscribeWS opens a WebSocket, authenticates and subscribes to vaultID,
// checking the initial notify.
func subscribeWS(t *testing.T, addr, token, vaultID string) *websocket.Conn {
	t.Helper()
	ws, _, err := websocket.Dial(context.Background(), "ws://"+addr+"/v1/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	wsSend(t, ws, &obsyncv1.ClientFrame{Frame: &obsyncv1.ClientFrame_Auth{Auth: &obsyncv1.Auth{Token: token}}})
	if f := wsRecv(t, ws); f.GetAuthOk() == nil {
		t.Fatalf("auth reply = %v", f)
	}
	wsSend(t, ws, &obsyncv1.ClientFrame{Frame: &obsyncv1.ClientFrame_Subscribe{Subscribe: &obsyncv1.Subscribe{VaultIds: []string{vaultID}}}})
	if n := wsRecv(t, ws).GetNotify(); n.GetSeq() != 0 {
		t.Fatalf("initial notify = %v", n)
	}
	return ws
}

// commitOneChunk uploads one chunk and commits a file version using it.
func commitOneChunk(c *client, vaultID string) {
	chunkID := bytes.Repeat([]byte{0xcd}, 32)
	c.raw("PUT", "/v1/vaults/"+vaultID+"/chunks/"+hex.EncodeToString(chunkID), []byte("ciphertext"), 204)
	var cr obsyncv1.CommitResponse
	c.call("POST", "/v1/vaults/"+vaultID+"/commit", &obsyncv1.CommitRequest{Commits: []*obsyncv1.Commit{{
		FileId: bytes.Repeat([]byte{1}, 32), VersionId: ids.Bytes(16), Epoch: 1, EncMeta: []byte("m"),
		ChunkIds: [][]byte{chunkID}, Size: 10,
	}}}, &cr, 200)
	if !cr.Results[0].Ok {
		c.t.Fatalf("commit = %v", cr.Results[0])
	}
}

type client struct {
	t     *testing.T
	base  string
	token string
}

func (c *client) call(method, path string, in, out proto.Message, wantStatus int) {
	c.t.Helper()
	var body []byte
	if in != nil {
		body, _ = proto.Marshal(in)
	}
	data := c.raw(method, path, body, wantStatus)
	if out != nil {
		if err := proto.Unmarshal(data, out); err != nil {
			c.t.Fatal(err)
		}
	}
}

func (c *client) raw(method, path string, body []byte, wantStatus int) []byte {
	c.t.Helper()
	req, _ := http.NewRequest(method, c.base+path, bytes.NewReader(body))
	if c.token != "" {
		req.Header.Set("Authorization", "Bearer "+c.token)
	}
	if method == "PUT" && strings.Contains(path, "/chunks/") {
		req.Header.Set("Content-Type", "application/octet-stream")
	} else {
		req.Header.Set("Content-Type", "application/x-protobuf")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != wantStatus {
		c.t.Fatalf("%s %s = %d, want %d (%q)", method, path, resp.StatusCode, wantStatus, data)
	}
	return data
}

func wsSend(t *testing.T, c *websocket.Conn, f *obsyncv1.ClientFrame) {
	t.Helper()
	data, _ := proto.Marshal(f)
	if err := c.Write(context.Background(), websocket.MessageBinary, data); err != nil {
		t.Fatal(err)
	}
}

func wsRecv(t *testing.T, c *websocket.Conn) *obsyncv1.ServerFrame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, data, err := c.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var f obsyncv1.ServerFrame
	if err := proto.Unmarshal(data, &f); err != nil {
		t.Fatal(err)
	}
	return &f
}

func buildApp(t *testing.T, dataDir string) *app.App {
	t.Helper()
	cfg, err := config.Load("", func(k string) string {
		if k == "OBSYNC_DATA_DIR" {
			return dataDir
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	a, err := app.Build(context.Background(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), app.Options{PasswordParams: auth.FastParams})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	return a
}

func TestBuildCreatesMissingDataDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "fresh", "data")
	buildApp(t, dir)
	fi, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if perm := fi.Mode().Perm(); perm != 0o700 {
		t.Fatalf("data dir mode = %o, want 700", perm)
	}
}

func TestEnsureDatabaseDir(t *testing.T) {
	base := t.TempDir()
	for _, tc := range []struct{ url, dir string }{
		{"file:" + filepath.Join(base, "a", "meta.db"), filepath.Join(base, "a")},
		{"file://" + filepath.Join(base, "b", "meta.db"), filepath.Join(base, "b")},
		{"file:" + filepath.Join(base, "c", "meta.db") + "?mode=rwc", filepath.Join(base, "c")},
	} {
		if err := app.EnsureDatabaseDir(tc.url); err != nil {
			t.Fatalf("%s: %v", tc.url, err)
		}
		if _, err := os.Stat(tc.dir); err != nil {
			t.Fatalf("%s: %v", tc.url, err)
		}
	}
	// Remote databases have no local directory.
	if err := app.EnsureDatabaseDir("libsql://db.example.com"); err != nil {
		t.Fatal(err)
	}
	// A file where the directory should be is reported with its path.
	blocker := filepath.Join(base, "blocker")
	if err := os.WriteFile(blocker, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	err := app.EnsureDatabaseDir("file:" + filepath.Join(blocker, "sub", "meta.db"))
	if err == nil || !strings.Contains(err.Error(), "create data dir "+filepath.Join(blocker, "sub")) {
		t.Fatalf("err = %v", err)
	}
}

// If the listener fails, Serve still stops the jobs and returns the error
// instead of hanging or leaking goroutines that use the store.
func TestServeReturnsListenerError(t *testing.T) {
	a := buildApp(t, t.TempDir())
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ln.Close()
	done := make(chan error, 1)
	go func() { done <- a.ServeWithMetrics(context.Background(), ln, nil) }()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("Serve returned nil for a closed listener")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return")
	}
}

// Build must not walk the blob tree; the maintenance runner it wires up
// sweeps stale temp files instead.
func TestStaleBlobTempFilesSweptByJobsNotBuild(t *testing.T) {
	dir := t.TempDir()
	blobDir := filepath.Join(dir, "blobs")
	if err := os.MkdirAll(blobDir, 0o750); err != nil {
		t.Fatal(err)
	}
	stale := filepath.Join(blobDir, ".tmp-123")
	if err := os.WriteFile(stale, []byte("junk"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(stale, old, old); err != nil {
		t.Fatal(err)
	}

	a := buildApp(t, dir)
	if _, err := os.Stat(stale); err != nil {
		t.Fatalf("Build swept the blob dir: %v", err)
	}
	if err := a.Jobs.RunOnce(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Fatalf("stale temp file survived maintenance (err=%v)", err)
	}
}

// The server's maintenance runner claims the daily blob sweep (and with it
// the orphan sweep); a runner built from JobsConfig alone, as obsync admin
// maintenance run builds one, leaves the day to the server.
func TestOnlyTheServerRunnerClaimsTheDailyBlobSweep(t *testing.T) {
	ctx := context.Background()
	claimed := func(a *app.App) bool {
		t.Helper()
		free, err := a.Store.ClaimJobRun(ctx, "blob_sweep", time.Now(), 24*time.Hour)
		if err != nil {
			t.Fatal(err)
		}
		return !free
	}

	served := buildApp(t, t.TempDir())
	if err := served.Jobs.RunOnce(ctx); err != nil {
		t.Fatal(err)
	}
	if !claimed(served) {
		t.Fatal("the server's maintenance pass did not claim the daily blob sweep")
	}

	onDemand := buildApp(t, t.TempDir())
	r := jobs.New(onDemand.Store, onDemand.Blobs, app.JobsConfig(config.Defaults()), time.Now, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if _, err := r.RunPass(ctx); err != nil {
		t.Fatal(err)
	}
	if claimed(onDemand) {
		t.Fatal("a pass on demand claimed the server's daily blob sweep")
	}
}

// Build applies the configured per-IP limit to login, leaving health alone.
func TestBuildWiresRateLimits(t *testing.T) {
	dir := t.TempDir()
	cfg, err := config.Load("", func(k string) string {
		switch k {
		case "OBSYNC_DATA_DIR":
			return dir
		case "OBSYNC_RATE_LIMIT_IP_RPS":
			return "0.5"
		case "OBSYNC_RATE_LIMIT_IP_BURST":
			return "1"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	a, err := app.Build(context.Background(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), app.Options{PasswordParams: auth.FastParams})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	srv := httptest.NewServer(a.Handler)
	defer srv.Close()
	c := &client{t: t, base: srv.URL}
	c.call("POST", "/v1/auth/login", &obsyncv1.LoginRequest{Username: "x", Password: "y"}, nil, 401)
	req, _ := http.NewRequest("POST", srv.URL+"/v1/auth/login", nil)
	req.Header.Set("Content-Type", "application/x-protobuf")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 429 || resp.Header.Get("Retry-After") != "2" {
		t.Fatalf("second login = %d Retry-After %q, want 429 and 2", resp.StatusCode, resp.Header.Get("Retry-After"))
	}
	c.raw("GET", "/healthz", nil, 200)
}
