package app_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"io"
	"log/slog"
	"net"
	"net/http"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/app"
	"github.com/jfms7s/obsidian-sync/server/internal/auth"
	"github.com/jfms7s/obsidian-sync/server/internal/config"
	obsyncv1 "github.com/jfms7s/obsidian-sync/server/internal/gen/obsync/v1"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
)

func buildWith(t *testing.T, vars map[string]string) (*app.App, config.Config) {
	t.Helper()
	dir := t.TempDir()
	cfg, err := config.Load("", func(k string) string {
		if k == "OBSYNC_DATA_DIR" {
			return dir
		}
		return vars[k]
	})
	if err != nil {
		t.Fatal(err)
	}
	a, err := app.Build(context.Background(), cfg, slog.New(slog.NewTextHandler(io.Discard, nil)),
		app.Options{PasswordParams: auth.FastParams, Version: "9.9.9-test"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close() })
	return a, cfg
}

func get(t *testing.T, url string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", url, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

// Without OBSYNC_METRICS_LISTEN nothing is collected and the API never
// serves /metrics.
func TestMetricsOffByDefault(t *testing.T) {
	a, _ := buildWith(t, nil)
	if a.Metrics != nil {
		t.Fatal("metrics are on without metrics_listen")
	}
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.ServeWithMetrics(ctx, ln, nil) }()
	if status, _ := get(t, "http://"+ln.Addr().String()+"/metrics"); status != 404 {
		t.Fatalf("GET /metrics on the API = %d, want 404", status)
	}
	stop()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

// With metrics on, /metrics answers on its own listener only, the counters
// move with real requests, no identifier appears, and both listeners close
// on shutdown.
func TestMetricsListener(t *testing.T) {
	a, cfg := buildWith(t, map[string]string{
		"OBSYNC_METRICS_LISTEN":      "127.0.0.1:0",
		"OBSYNC_RATE_LIMIT_IP_RPS":   "0.01",
		"OBSYNC_RATE_LIMIT_IP_BURST": "4",
	})
	if a.Metrics == nil {
		t.Fatal("metrics are off with metrics_listen set")
	}
	createUser(t, a, cfg, "metricsuser", "correct horse")
	mln, _ := net.Listen("tcp", "127.0.0.1:0")
	goroutines := runtime.NumGoroutine()
	ln, stop, done := startServe(t, a, mln)
	base, metricsURL := "http://"+ln.Addr().String(), "http://"+mln.Addr().String()+"/metrics"
	c := &client{t: t, base: base}

	if status, _ := get(t, base+"/metrics"); status != 404 {
		t.Fatalf("GET /metrics on the API = %d, want 404", status)
	}
	traffic := driveMetricsTraffic(c)
	body := awaitFirstMaintenancePass(t, metricsURL)
	assertMetricsCounters(t, body)
	assertNoIdentifiers(t, a, body, traffic)

	stop()
	expectServeReturns(t, done, 10*time.Second, "Serve did not return")
	req, _ := http.NewRequest("GET", metricsURL, nil)
	if resp, err := http.DefaultClient.Do(req); err == nil {
		resp.Body.Close()
		t.Fatal("the metrics listener still answers after shutdown")
	}
	assertGoroutinesSettle(t, goroutines)
}

// trafficIDs are the identifiers the metrics traffic created.
type trafficIDs struct{ deviceID, vaultID, chunk, fileID string }

// driveMetricsTraffic logs in (once failing), makes a vault, moves a chunk,
// commits (one ok, one conflict) and then exhausts the IP login budget.
func driveMetricsTraffic(c *client) trafficIDs {
	// One failed login, then a good one (the IP budget is 4).
	c.call("POST", "/v1/auth/login", &obsyncv1.LoginRequest{Username: "metricsuser", Password: "wrong one"}, nil, 401)
	var login obsyncv1.LoginResponse
	c.call("POST", "/v1/auth/login", &obsyncv1.LoginRequest{Username: "metricsuser", Password: "correct horse", DeviceName: "metrics-laptop"}, &login, 200)
	c.token = login.Token
	vaultID := ids.New()
	c.call("POST", "/v1/vaults", &obsyncv1.CreateVaultRequest{VaultId: vaultID, EncName: []byte("n"),
		Keys: []*obsyncv1.VaultKey{{Epoch: 0, SealedKey: []byte("k0")}, {Epoch: 1, SealedKey: []byte("k1")}}}, nil, 201)
	chunk := bytes.Repeat([]byte{7}, 32)
	putChunk(c, vaultID, chunk, "ciphertext")
	c.call("GET", "/v1/vaults/"+vaultID+"/chunks/"+hex.EncodeToString(chunk), nil, nil, 200)
	fileID := bytes.Repeat([]byte{1}, 32)
	var cr obsyncv1.CommitResponse
	c.call("POST", "/v1/vaults/"+vaultID+"/commit", &obsyncv1.CommitRequest{Commits: []*obsyncv1.Commit{
		{FileId: fileID, VersionId: ids.Bytes(16), Epoch: 1, EncMeta: []byte("m"), ChunkIds: [][]byte{chunk}, Size: 10},
		{FileId: fileID, VersionId: ids.Bytes(16), Epoch: 1, EncMeta: []byte("m")}, // also "new": a conflict
	}}, &cr, 200)
	// Spend the rest of the address's login budget: refused with 429.
	for i := 0; i < 2; i++ {
		c.call("POST", "/v1/auth/login", &obsyncv1.LoginRequest{Username: "metricsuser", Password: "wrong one"}, nil, 401)
	}
	c.call("POST", "/v1/auth/login", &obsyncv1.LoginRequest{Username: "metricsuser", Password: "wrong one"}, nil, 429)
	return trafficIDs{deviceID: login.DeviceId, vaultID: vaultID, chunk: hex.EncodeToString(chunk), fileID: hex.EncodeToString(fileID)}
}

// awaitFirstMaintenancePass returns the metrics body once the maintenance
// runner's first pass (made at once by Serve) has been counted.
func awaitFirstMaintenancePass(t *testing.T, metricsURL string) string {
	t.Helper()
	var body string
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		var status int
		status, body = get(t, metricsURL)
		if status != 200 {
			t.Fatalf("GET /metrics = %d", status)
		}
		if !strings.Contains(body, `obsync_maintenance_runs_total{result="ok"} 0`) || time.Now().After(deadline) {
			return body
		}
	}
}

func assertMetricsCounters(t *testing.T, body string) {
	t.Helper()
	for _, want := range []string{
		`obsync_build_info{version="9.9.9-test"} 1`,
		`obsync_logins_total{result="ok"} 1`, `obsync_logins_total{result="failed"} 3`,
		`obsync_commits_total{result="ok"} 1`, `obsync_commits_total{result="conflict"} 1`,
		"obsync_chunk_uploads_total 1", "obsync_chunk_upload_bytes_total 10", "obsync_chunk_downloads_total 1",
		`obsync_rate_limited_total{limiter="ip"} 1`,
		`obsync_maintenance_runs_total{result="ok"} 1`, `obsync_maintenance_runs_total{result="failed"} 0`,
		"obsync_users 1", "obsync_vaults 1", "obsync_devices_active 1", "obsync_storage_used_bytes 10",
	} {
		if !strings.Contains(body, "\n"+want+"\n") {
			t.Errorf("metrics lack %q:\n%s", want, body)
		}
	}
	if strings.Contains(body, `obsync_maintenance_last_success_timestamp_seconds 0`+"\n") {
		t.Error("the last-success timestamp did not move")
	}
}

// assertNoIdentifiers checks no identifier of the account, its device or its
// vault appears in body.
func assertNoIdentifiers(t *testing.T, a *app.App, body string, traffic trafficIDs) {
	t.Helper()
	var user string
	if u, err := a.Store.UserByUsername(context.Background(), "metricsuser"); err == nil {
		user = u.ID
	}
	for _, secret := range []string{"metricsuser", user, traffic.deviceID, "metrics-laptop", traffic.vaultID, traffic.chunk, traffic.fileID} {
		if secret != "" && strings.Contains(body, secret) {
			t.Errorf("metrics contain the identifier %q", secret)
		}
	}
}

// assertGoroutinesSettle fails if goroutines linger after shutdown.
func assertGoroutinesSettle(t *testing.T, before int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for runtime.NumGoroutine() > before+2 && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > before+2 {
		t.Fatalf("%d goroutines after shutdown, %d before Serve", n, before)
	}
}

func putChunk(c *client, vaultID string, id []byte, body string) {
	c.t.Helper()
	req, _ := http.NewRequest("PUT", c.base+"/v1/vaults/"+vaultID+"/chunks/"+hex.EncodeToString(id), strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		c.t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 204 {
		c.t.Fatalf("put chunk = %d", resp.StatusCode)
	}
}

// serveBoth runs ServeWithMetrics on two loopback listeners until the test
// ends and returns the API and metrics base URLs.
func serveBoth(t *testing.T, a *app.App) (api, metricsBase string) {
	t.Helper()
	ln, _ := net.Listen("tcp", "127.0.0.1:0")
	mln, _ := net.Listen("tcp", "127.0.0.1:0")
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.ServeWithMetrics(ctx, ln, mln) }()
	t.Cleanup(func() {
		stop()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
	return "http://" + ln.Addr().String(), "http://" + mln.Addr().String()
}

// With profiling on, pprof answers on the metrics listener only, and a CPU
// profile streams through the real server (no write timeout cuts it off).
func TestMetricsListenerProfiling(t *testing.T) {
	a, _ := buildWith(t, map[string]string{"OBSYNC_METRICS_LISTEN": "127.0.0.1:0", "OBSYNC_PROFILING": "true"})
	api, m := serveBoth(t, a)
	for _, path := range []string{"/debug/pprof/", "/debug/pprof/heap", "/debug/pprof/goroutine", "/debug/pprof/mutex", "/debug/pprof/block", "/metrics"} {
		if status, _ := get(t, m+path); status != 200 {
			t.Errorf("GET %s on the metrics listener = %d, want 200", path, status)
		}
	}
	if status, body := get(t, m+"/debug/pprof/profile?seconds=1"); status != 200 || len(body) == 0 {
		t.Errorf("CPU profile = %d, %d bytes", status, len(body))
	}
	for _, path := range []string{"/debug/pprof/", "/debug/pprof/profile?seconds=1", "/debug/pprof/heap"} {
		if status, _ := get(t, api+path); status != 404 {
			t.Errorf("GET %s on the API = %d, want 404", path, status)
		}
	}
}

// With profiling off, the metrics listener serves /metrics and no pprof.
func TestMetricsListenerNoProfiling(t *testing.T) {
	a, _ := buildWith(t, map[string]string{"OBSYNC_METRICS_LISTEN": "127.0.0.1:0"})
	api, m := serveBoth(t, a)
	if status, _ := get(t, m+"/metrics"); status != 200 {
		t.Errorf("GET /metrics = %d, want 200", status)
	}
	for _, base := range []string{m, api} {
		if status, _ := get(t, base+"/debug/pprof/"); status != 404 {
			t.Errorf("GET %s/debug/pprof/ = %d, want 404", base, status)
		}
	}
}

// A CPU profile in flight (Alloy holds one 14s of every 15s) must not hold
// up a graceful shutdown: it ends with the server, and Serve returns nil.
func TestMetricsListenerShutdownDuringProfile(t *testing.T) {
	a, _ := buildWith(t, map[string]string{"OBSYNC_METRICS_LISTEN": "127.0.0.1:0", "OBSYNC_PROFILING": "true"})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	mln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- a.ServeWithMetrics(ctx, ln, mln) }()
	profiled := make(chan struct{})
	go func() {
		defer close(profiled)
		if resp, err := http.Get("http://" + mln.Addr().String() + "/debug/pprof/profile?seconds=30"); err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()
	time.Sleep(300 * time.Millisecond) // let the profile start
	start := time.Now()
	stop()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Serve = %v, want nil", err)
		}
		if d := time.Since(start); d > 3*time.Second {
			t.Fatalf("shutdown took %s with a profile in flight", d)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("Serve did not return")
	}
	<-profiled
}
