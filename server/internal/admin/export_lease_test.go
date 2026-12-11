package admin_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/admin"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
)

// Losing the maintenance lease mid-export (a renewal refused, or failing)
// stops the export: maintenance could now delete chunks the snapshot lists.
func TestExportStopsWhenTheLeaseIsLost(t *testing.T) {
	for name, tc := range map[string]struct {
		renewErr error
		want     string
	}{
		"renewal refused": {nil, "lost the maintenance lease during the export, so nothing was kept; try again"},
		"renewal fails":   {errDisk, "could not renew the maintenance lease during the export, so nothing was kept; try again"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newExportEnv(t)
			e.seedFew()
			loser := newLeaseLoser(e.st, tc.renewErr)
			out := t.TempDir()
			d, _ := e.deps(func(d *admin.Deps) {
				d.Store = loser
				d.LeaseRenew = time.Millisecond
				d.Link = loser.linkAfterLoss
			})
			err := admin.Run(ctx, []string{"export", "--out", out}, d)
			if err == nil || (err.Error() != tc.want && !strings.HasPrefix(err.Error(), tc.want+": ")) {
				t.Fatalf("err = %v, want %q", err, tc.want)
			}
			if tc.renewErr != nil && !errors.Is(err, tc.renewErr) {
				t.Fatalf("err = %v does not wrap the renewal's error", err)
			}
			wantNothingKept(t, out, true)
			wantLeaseFree(t, e.st)
		})
	}
}

// leaseLoser is the real store whose lease renewals succeed until the first
// blob is linked, and then fail.
type leaseLoser struct {
	*store.Store
	renewErr error
	armed    chan struct{}
	arm      sync.Once
	lostOnce sync.Once
	// lost receives the export's context once a renewal has failed.
	lost chan context.Context
}

func newLeaseLoser(st *store.Store, renewErr error) *leaseLoser {
	return &leaseLoser{Store: st, renewErr: renewErr, armed: make(chan struct{}), lost: make(chan context.Context, 1)}
}

func (l *leaseLoser) AcquireLease(ctx context.Context, name, holder string, ttl time.Duration) (bool, error) {
	select {
	case <-l.armed:
	default:
		return l.Store.AcquireLease(ctx, name, holder, ttl)
	}
	l.lostOnce.Do(func() { l.lost <- ctx })
	return false, l.renewErr
}

// linkAfterLoss arms the loss on the first blob and waits until the export
// has been cancelled for it, then links.
func (l *leaseLoser) linkAfterLoss(oldname, newname string) error {
	first := false
	l.arm.Do(func() { first = true; close(l.armed) })
	if first && !l.waitForCancel() {
		return errors.New("the export went on after losing the lease")
	}
	return os.Link(oldname, newname)
}

// waitForCancel reports whether a renewal failed and the export's context
// then ended, within a generous timeout.
func (l *leaseLoser) waitForCancel() bool {
	timeout := time.After(10 * time.Second)
	select {
	case exportCtx := <-l.lost:
		select {
		case <-exportCtx.Done():
			return true
		case <-timeout:
		}
	case <-timeout:
	}
	return false
}

// An export that never gets the lease stops when its context ends, whether
// it was waiting for maintenance or cancelled before it began.
func TestExportCancelledBeforeTheLease(t *testing.T) {
	e := newExportEnv(t)
	e.seedFew()
	d, _ := e.deps()

	done, cancel := context.WithCancel(ctx)
	cancel()
	out := filepath.Join(t.TempDir(), "x")
	if err := admin.Run(done, []string{"export", "--out", out}, d); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled before the start: err = %v", err)
	}
	wantNothingKept(t, out, false)

	// Maintenance holds the lease, and asking for it ignores the context: only
	// the export's own wait can notice the context ending. An export that
	// polled on regardless would give up only at --wait, with another error.
	d.Store = leaseHeld{e.st}
	short, stop := context.WithTimeout(ctx, 100*time.Millisecond)
	defer stop()
	start := time.Now()
	err := admin.Run(short, []string{"export", "--out", out, "--wait", "1m"}, d)
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 5*time.Second {
		t.Fatalf("waiting for maintenance: err = %v after %v, want the context's end", err, time.Since(start))
	}
	wantNothingKept(t, out, false)
}

// leaseHeld is the real store with the maintenance lease always held by
// someone else.
type leaseHeld struct{ *store.Store }

func (leaseHeld) AcquireLease(context.Context, string, string, time.Duration) (bool, error) {
	return false, nil
}

// A lease the export cannot give back is only a warning: it expires.
func TestExportWarnsWhenTheLeaseCannotBeReleased(t *testing.T) {
	e := newExportEnv(t)
	e.seedFew()
	out := filepath.Join(t.TempDir(), "x")
	d, stdout := e.deps(func(d *admin.Deps) { d.Store = faultStore{Store: e.st, failOn: "ReleaseLease"} })
	if err := admin.Run(ctx, []string{"export", "--out", out}, d); err != nil {
		t.Fatal(err)
	}
	wantOutput(t, stdout.String(), "warning: could not release the maintenance lease (it expires in 10m0s)", errDisk.Error())
	readManifest(t, out)
}
