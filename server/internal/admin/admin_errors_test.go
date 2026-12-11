package admin_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/iotest"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/admin"
	"github.com/jfms7s/obsidian-sync/server/internal/jobs"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
	"github.com/jfms7s/obsidian-sync/server/internal/store/storetest"
)

// errDisk is the failure faultStore and faultSnapshot inject.
var errDisk = errors.New("database is on fire")

// faultStore is the real store with the method named failOn failing.
type faultStore struct {
	*store.Store
	failOn string
}

func (f faultStore) fault(method string) error {
	if f.failOn == method {
		return errDisk
	}
	return nil
}

func (f faultStore) CreateUser(ctx context.Context, u store.User) error {
	if err := f.fault("CreateUser"); err != nil {
		return err
	}
	return f.Store.CreateUser(ctx, u)
}

func (f faultStore) UserByUsername(ctx context.Context, username string) (store.User, error) {
	if err := f.fault("UserByUsername"); err != nil {
		return store.User{}, err
	}
	return f.Store.UserByUsername(ctx, username)
}

func (f faultStore) ListUsers(ctx context.Context) ([]store.User, error) {
	if err := f.fault("ListUsers"); err != nil {
		return nil, err
	}
	return f.Store.ListUsers(ctx)
}

func (f faultStore) SetPassword(ctx context.Context, userID, hash string) error {
	if err := f.fault("SetPassword"); err != nil {
		return err
	}
	return f.Store.SetPassword(ctx, userID, hash)
}

func (f faultStore) DeleteUser(ctx context.Context, userID string) ([]string, error) {
	if err := f.fault("DeleteUser"); err != nil {
		return nil, err
	}
	return f.Store.DeleteUser(ctx, userID)
}

func (f faultStore) UserFootprint(ctx context.Context, userID string) (store.Footprint, error) {
	if err := f.fault("UserFootprint"); err != nil {
		return store.Footprint{}, err
	}
	return f.Store.UserFootprint(ctx, userID)
}

func (f faultStore) ListDevices(ctx context.Context, userID string) ([]store.Device, error) {
	if err := f.fault("ListDevices"); err != nil {
		return nil, err
	}
	return f.Store.ListDevices(ctx, userID)
}

func (f faultStore) RevokeDevice(ctx context.Context, userID, deviceID string) error {
	if err := f.fault("RevokeDevice"); err != nil {
		return err
	}
	return f.Store.RevokeDevice(ctx, userID, deviceID)
}

func (f faultStore) RevokeAllDevices(ctx context.Context, userID string) (int, error) {
	if err := f.fault("RevokeAllDevices"); err != nil {
		return 0, err
	}
	return f.Store.RevokeAllDevices(ctx, userID)
}

func (f faultStore) TOTP(ctx context.Context, userID string) (store.TOTPState, error) {
	if err := f.fault("TOTP"); err != nil {
		return store.TOTPState{}, err
	}
	return f.Store.TOTP(ctx, userID)
}

func (f faultStore) DisableTOTP(ctx context.Context, userID string) error {
	if err := f.fault("DisableTOTP"); err != nil {
		return err
	}
	return f.Store.DisableTOTP(ctx, userID)
}

func (f faultStore) Snapshot(ctx context.Context, path string) error {
	if err := f.fault("Snapshot"); err != nil {
		return err
	}
	return f.Store.Snapshot(ctx, path)
}

func (f faultStore) ReleaseLease(ctx context.Context, name, holder string) error {
	if err := f.fault("ReleaseLease"); err != nil {
		return err
	}
	return f.Store.ReleaseLease(ctx, name, holder)
}

// failing makes the command's store fail its method failOn.
func (c *cliEnv) failing(failOn string) func(*admin.Deps) {
	return func(d *admin.Deps) { d.Store = faultStore{Store: c.st, failOn: failOn} }
}

// A database error in any command reaches the operator, and the command
// changes nothing it had not done before the error.
func TestCommandsReturnStoreErrors(t *testing.T) {
	c := newCLIEnv(t)
	createAlice(t, c.st, c.blobs)
	seedAliceData(t, c.st, c.blobs, "k/1")
	for _, tc := range []struct {
		failOn string
		stdin  string
		args   []string
	}{
		{"CreateUser", "correct horse\n", []string{"user", "create", "--username", "bob"}},
		{"ListUsers", "", []string{"user", "list"}},
		{"UserByUsername", "", []string{"user", "delete", "--username", "alice", "--yes"}},
		{"UserFootprint", "", []string{"user", "delete", "--username", "alice"}},
		{"DeleteUser", "", []string{"user", "delete", "--username", "alice", "--yes"}},
		{"UserByUsername", "battery staple\n", []string{"user", "set-password", "--username", "alice"}},
		{"SetPassword", "battery staple\n", []string{"user", "set-password", "--username", "alice"}},
		{"TOTP", "", []string{"user", "totp", "status", "--username", "alice"}},
		{"DisableTOTP", "", []string{"user", "totp", "disable", "--username", "alice"}},
		{"ListDevices", "", []string{"device", "list", "--username", "alice"}},
		{"UserByUsername", "", []string{"device", "revoke", "--username", "alice", "--all"}},
		{"RevokeAllDevices", "", []string{"device", "revoke", "--username", "alice", "--all"}},
		{"RevokeDevice", "", []string{"device", "revoke", "--username", "alice", "--id", "some-device"}},
	} {
		if _, err := c.runWith(c.failing(tc.failOn), tc.stdin, tc.args...); !errors.Is(err, errDisk) {
			t.Errorf("%v with %s failing: err = %v, want the store's error", tc.args, tc.failOn, err)
		}
	}
	if _, err := c.st.UserByUsername(ctx, "bob"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("bob was created despite the error: %v", err)
	}
	c.wantPassword("alice", "correct horse")
	if _, err := c.blobs.Get(ctx, "k/1"); err != nil {
		t.Fatalf("a failed delete removed alice's blob: %v", err)
	}
}

// When the new password is stored but signing the devices out fails, the
// operator is told the password did change.
func TestSetPasswordReportsAFailedRevoke(t *testing.T) {
	c := newCLIEnv(t)
	createAlice(t, c.st, c.blobs)
	svc, tokens := seedDevices(t, c.st)
	_, err := c.runWith(c.failing("RevokeAllDevices"), "battery staple\n",
		"user", "set-password", "--username", "alice", "--revoke-devices")
	if err == nil || !strings.HasPrefix(err.Error(), "password changed, but revoking the devices failed: ") || !errors.Is(err, errDisk) {
		t.Fatalf("err = %v", err)
	}
	c.wantPassword("alice", "battery staple")
	if _, err := svc.Authenticate(ctx, tokens[0]); err != nil {
		t.Fatalf("the device was signed out after all: %v", err)
	}
}

func TestUserTOTPStatusWhileSetUpIsPending(t *testing.T) {
	c := newCLIEnv(t)
	u := storetest.SeedUser(t, c.st, "alice")
	if ok, err := c.st.SetPendingTOTP(ctx, u.ID, []byte("pending secret")); err != nil || !ok {
		t.Fatalf("SetPendingTOTP = %v, %v", ok, err)
	}
	out := c.mustRun("", "user", "totp", "status", "--username", "alice")
	wantOutput(t, out, "two-step sign-in is off for alice (set-up started, not confirmed)")
}

// A revoked device stays in the list, with when it was revoked.
func TestDeviceListShowsWhenADeviceWasRevoked(t *testing.T) {
	c := newCLIEnv(t)
	createAlice(t, c.st, c.blobs)
	seedDevices(t, c.st)
	u, _ := c.st.UserByUsername(ctx, "alice")
	devices, _ := c.st.ListDevices(ctx, u.ID)
	if err := c.st.RevokeDevice(ctx, u.ID, devices[0].ID); err != nil {
		t.Fatal(err)
	}
	devices, _ = c.st.ListDevices(ctx, u.ID)
	out := c.mustRun("", "device", "list", "--username", "alice")
	for _, dev := range devices {
		want := "-"
		if dev.Revoked() {
			want = time.UnixMilli(dev.RevokedAtMs).UTC().Format(time.RFC3339)
		}
		if got := revokedColumn(t, out, dev.ID); got != want {
			t.Errorf("device %s (%s): REVOKED = %q, want %q\n%s", dev.ID, dev.Name, got, want, out)
		}
	}
}

// revokedColumn returns the last column of the row for device id.
func revokedColumn(t *testing.T, out, id string) string {
	t.Helper()
	for _, line := range strings.Split(out, "\n") {
		if fields := strings.Fields(line); len(fields) > 0 && fields[0] == id {
			return fields[len(fields)-1]
		}
	}
	t.Fatalf("no row for device %s in\n%s", id, out)
	return ""
}

func TestUsageErrors(t *testing.T) {
	c := newCLIEnv(t)
	createAlice(t, c.st, c.blobs)
	for _, args := range [][]string{
		{"user", "create", "--username", "bob", "--admin"},
		{"device", "list", "--username", "alice", "extra"},
		{"user", "delete", "--force", "--username", "alice"},
	} {
		if _, err := c.run("correct horse\n", args...); err == nil || !strings.HasPrefix(err.Error(), "usage: obsync admin") {
			t.Errorf("%v: err = %v, want the usage", args, err)
		}
	}
	if _, err := c.st.UserByUsername(ctx, "alice"); err != nil {
		t.Fatalf("alice is gone: %v", err)
	}
}

func TestPasswordReadErrorIsReported(t *testing.T) {
	c := newCLIEnv(t)
	_, err := c.runWith(func(d *admin.Deps) { d.Stdin = iotest.ErrReader(errDisk) }, "", "user", "create", "--username", "bob")
	if err == nil || !strings.HasPrefix(err.Error(), "read password: ") || !errors.Is(err, errDisk) {
		t.Fatalf("err = %v", err)
	}
	if _, err := c.st.UserByUsername(ctx, "bob"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("bob was created: %v", err)
	}
}

func TestMaintenanceRunFailures(t *testing.T) {
	c := newCLIEnv(t)
	_, err := c.run("", "maintenance", "run")
	if err == nil || err.Error() != "maintenance is not available" {
		t.Fatalf("without a runner: err = %v", err)
	}
	_, err = c.runWith(func(d *admin.Deps) {
		d.Maintenance = func(context.Context, time.Time) (jobs.Report, error) { return jobs.Report{}, errDisk }
	}, "", "maintenance", "run")
	if !errors.Is(err, errDisk) {
		t.Fatalf("a failing pass: err = %v, want its error", err)
	}
}
