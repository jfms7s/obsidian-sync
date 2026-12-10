// Package jobs runs periodic maintenance: retention pruning, chunk garbage
// collection, then removal of stale blob temp files (once a day in the
// server, on every pass run on demand) and, in the server only, of orphaned
// blobs. A database lease makes one process run it at a time, and lets
// obsync admin export keep it from deleting anything while a backup is taken.
package jobs

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/blob"
	"github.com/jfms7s/obsidian-sync/server/internal/config"
	"github.com/jfms7s/obsidian-sync/server/internal/ids"
	"github.com/jfms7s/obsidian-sync/server/internal/metrics"
	"github.com/jfms7s/obsidian-sync/server/internal/store"
)

// LeaseName is the database lease a maintenance pass holds. Anything that
// must not see chunks or versions deleted under it (obsync admin export)
// holds the same lease.
const LeaseName = "maintenance"

const (
	gcBatch         = 500
	maxGCBatches    = 100
	defaultInterval = time.Hour
	releaseTimeout  = 5 * time.Second
	// passLeaseTTL bounds how long a pass that died (or a copy of the
	// database taken during one) keeps maintenance off; a running pass renews
	// its lease every passLeaseRenew.
	passLeaseTTL   = 10 * time.Minute
	passLeaseRenew = 2 * time.Minute
	// staleTempAge is how old a blob temp file must be before it is swept;
	// younger ones may belong to a Put still running in some process.
	staleTempAge = time.Hour
	// sweepInterval is the least time between two sweeps of the blob
	// directory (temp files and orphaned blobs) by any server using the
	// database. A sweep walks the whole blob tree, and temp files and orphans
	// only appear after a crash or a failed delete.
	sweepInterval = 24 * time.Hour
	// sweepJob names the blob sweep in the database's job_runs table.
	sweepJob = "blob_sweep"
	// orphanBatch is how many old blob keys the orphan sweep collects before
	// it checks them for rows.
	orphanBatch = gcBatch
	// maxOrphanDeletes caps the blobs one orphan sweep deletes, so a mistake
	// costs at most this many blobs a day while an operator notices the
	// warning and the metric.
	maxOrphanDeletes = 10_000
	// maxOrphanCandidates caps the orphan candidates recorded in the
	// database; a sweep records no new ones while the table holds this many.
	maxOrphanCandidates = 10_000
	// orphanWarnAbove is how many orphans one sweep may delete, or newly
	// find, before it logs that at WARN rather than INFO.
	orphanWarnAbove = 100
)

// TempSweeper is implemented by blob stores that can leave temp files behind
// after a crash (blob.FS). The runner sweeps them once per pass when the
// store supports it. blob.FS is single-node only; clustered deployments use
// object storage, which has no temp files to sweep.
type TempSweeper interface {
	SweepTemp(ctx context.Context, olderThan time.Duration) (int, error)
}

// OrphanSweeper is implemented by blob stores that can list their blobs
// (blob.FS). The runner then reclaims old blobs that no chunk row names.
type OrphanSweeper interface {
	// WalkKeys calls fn with each blob key last written more than olderThan
	// ago, skipping temp files, and stops with fn's error.
	WalkKeys(ctx context.Context, olderThan time.Duration, fn func(key string) error) error
}

type Store interface {
	AcquireLease(ctx context.Context, name, holder string, ttl time.Duration) (bool, error)
	ReleaseLease(ctx context.Context, name, holder string) error
	LeaseExpiry(ctx context.Context, name string) (until time.Time, held bool, err error)
	Prune(ctx context.Context, p store.PrunePolicy) (store.PruneStats, error)
	DeadChunks(ctx context.Context, touchedBeforeMs int64, limit int) ([]store.DeadChunk, error)
	DeleteDeadChunks(ctx context.Context, cs []store.DeadChunk, touchedBeforeMs int64) ([]store.DeadChunk, error)
	BlobKeysExist(ctx context.Context, keys []string) (map[string]bool, error)
	HasChunks(ctx context.Context) (bool, error)
	LastChunkActivity(ctx context.Context) (at time.Time, ok bool, err error)
	ClaimJobRun(ctx context.Context, name string, at time.Time, every time.Duration) (bool, error)
	OrphanCandidates(ctx context.Context, keys []string) (map[string]store.OrphanCandidate, error)
	RecordOrphanCandidates(ctx context.Context, keys []string, holder string, at time.Time) error
	DropOrphanCandidates(ctx context.Context, keys []string) error
	DropOrphanCandidatesSeenBefore(ctx context.Context, at time.Time) (int, error)
	CountOrphanCandidates(ctx context.Context) (int, error)
}

type Config struct {
	Interval  time.Duration // <= 0 means one hour
	Retention config.Retention
	GCGrace   time.Duration
	// ChunkBlobKey reports whether a blob key has the shape the upload path
	// gives chunk blobs (syncsvc.IsBlobKey). The orphan sweep deletes only
	// such keys; nil turns the orphan sweep off.
	ChunkBlobKey func(key string) bool
	// Metrics counts the passes and what they removed; nil records nothing.
	Metrics *metrics.Obsync
	// LongRunning marks the runner of a server process (obsync serve), which
	// lives as long as the process. Only such a runner sweeps the blob
	// directory once a day per database, claiming the day in the database,
	// and reclaims orphaned blobs. Any other runner (obsync admin maintenance
	// run) sweeps stale temp files on every pass, and leaves the daily claim
	// and the orphan candidates alone.
	LongRunning bool
}

type Runner struct {
	st     Store
	blobs  blob.Store
	cfg    Config
	holder string
	now    func() time.Time
	log    *slog.Logger
	// leaseRenew is how often a running pass renews its lease.
	leaseRenew time.Duration
	// sweepNow is the clock of the blob sweep: when it may run and how long
	// an orphan has been a candidate. It is the real clock even when now is
	// not, so a pass "as of" a later time neither ages candidates nor holds
	// real sweeps off.
	sweepNow func() time.Time
	// uptime is how long the runner has existed, by the monotonic clock, so
	// a step of the wall clock does not change it. An orphan is deleted only
	// by a runner that has existed for its whole wait.
	uptime func() time.Duration
	// firstActivity is store.LastChunkActivity as this runner's first orphan
	// sweep read it (zero if there was none), once activityRead is set. Every
	// candidate this runner records is recorded at or after that sweep.
	firstActivity time.Time
	activityRead  bool
	// maxOrphanDeletes and maxOrphanCandidates cap the orphan sweep.
	maxOrphanDeletes, maxOrphanCandidates int
}

func New(st Store, blobs blob.Store, cfg Config, now func() time.Time, log *slog.Logger) *Runner {
	if cfg.Interval <= 0 {
		cfg.Interval = defaultInterval
	}
	started := time.Now() // carries a monotonic clock reading
	return &Runner{st: st, blobs: blobs, cfg: cfg, holder: ids.New(), now: now, log: log,
		leaseRenew: passLeaseRenew, sweepNow: time.Now,
		uptime:           func() time.Duration { return time.Since(started) },
		maxOrphanDeletes: maxOrphanDeletes, maxOrphanCandidates: maxOrphanCandidates}
}

// Run calls RunOnce immediately and then every Interval until ctx ends. On
// return it releases the lease if it holds it.
func (r *Runner) Run(ctx context.Context) {
	ticker := time.NewTicker(r.cfg.Interval)
	defer ticker.Stop()
	defer r.releaseLease(ctx)
	for {
		if err := r.RunOnce(ctx); err != nil && ctx.Err() == nil {
			r.log.Error("maintenance failed", "err", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// releaseLease gives the lease up so a restarted or other replica need not
// wait for it to expire. Best effort: a failure only delays maintenance.
func (r *Runner) releaseLease(ctx context.Context) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), releaseTimeout)
	defer cancel()
	if err := r.st.ReleaseLease(ctx, LeaseName, r.holder); err != nil {
		r.log.Warn("release maintenance lease", "err", err)
	}
}

// Report is what one maintenance pass did.
type Report struct {
	VersionsPruned int // by history retention or trash purge
	FilesPurged    int // deleted files whose trash time ran out
	ChunksDeleted  int
}

// ErrLeaseHeld means another process holds the maintenance lease: a pass or
// an export is running (or a copy of the database was taken during one).
var ErrLeaseHeld = errors.New("another process holds the maintenance lease")

// LeaseHeldError is the ErrLeaseHeld that RunPass returns: it says when the
// other holder's lease runs out unless that holder renews it.
type LeaseHeldError struct {
	Until time.Time
}

func (e *LeaseHeldError) Error() string {
	return fmt.Sprintf("%v until %s", ErrLeaseHeld, e.Until.UTC().Format(time.RFC3339))
}

func (e *LeaseHeldError) Is(target error) bool { return target == ErrLeaseHeld }

// RunOnce runs one pass if this runner can take the lease, then gives the
// lease back, so between passes an export or an on-demand pass can take it.
// Without the lease it does nothing.
func (r *Runner) RunOnce(ctx context.Context) error {
	rep, ran, err := r.pass(ctx)
	switch {
	case !ran && err == nil:
		r.cfg.Metrics.MaintenanceSkipped()
	case err != nil:
		r.cfg.Metrics.MaintenanceFailed()
	default:
		r.cfg.Metrics.MaintenanceDone(r.now(), rep.VersionsPruned, rep.FilesPurged, rep.ChunksDeleted)
	}
	if ran {
		r.releaseLease(ctx)
	}
	return err
}

// RunPass runs one pass on demand (obsync admin maintenance run) and gives
// the lease back afterwards. It returns a *LeaseHeldError (ErrLeaseHeld if
// the lease's expiry cannot be read), doing nothing, while another process
// holds the lease.
func (r *Runner) RunPass(ctx context.Context) (Report, error) {
	rep, ran, err := r.pass(ctx)
	if !ran {
		if err == nil {
			err = r.leaseHeld(ctx)
		}
		return Report{}, err
	}
	r.releaseLease(ctx)
	return rep, err
}

// leaseHeld describes the lease another process holds. The expiry only
// helps the operator, so failing to read it still reports ErrLeaseHeld.
func (r *Runner) leaseHeld(ctx context.Context) error {
	until, held, err := r.st.LeaseExpiry(ctx, LeaseName)
	if err != nil || !held { // !held: it ran out since AcquireLease
		return ErrLeaseHeld
	}
	return &LeaseHeldError{Until: until}
}

// pass takes the lease and runs one pass, renewing the lease while it runs;
// ran reports whether it got the lease.
func (r *Runner) pass(ctx context.Context) (rep Report, ran bool, err error) {
	ok, err := r.st.AcquireLease(ctx, LeaseName, r.holder, passLeaseTTL)
	if err != nil {
		return Report{}, false, fmt.Errorf("acquire lease: %w", err)
	}
	if !ok {
		return Report{}, false, nil
	}
	pctx, stop := r.holdLease(ctx)
	rep, err = r.maintain(pctx)
	if err != nil && ctx.Err() == nil && pctx.Err() != nil {
		err = fmt.Errorf("%w: %w", context.Cause(pctx), err)
	}
	stop()
	return rep, true, err
}

// holdLease renews the lease every leaseRenew until stop is called. Losing
// it (a renewal refused or failing) cancels the returned context: another
// process may then run a pass, or an export may snapshot, alongside this one.
func (r *Runner) holdLease(ctx context.Context) (_ context.Context, stop func()) {
	ctx, cancel := context.WithCancelCause(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		t := time.NewTicker(r.leaseRenew)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
			}
			ok, err := r.st.AcquireLease(ctx, LeaseName, r.holder, passLeaseTTL)
			if ctx.Err() != nil {
				return
			}
			if err != nil {
				cancel(fmt.Errorf("renew the maintenance lease: %w", err))
				return
			}
			if !ok {
				cancel(errors.New("lost the maintenance lease during the pass"))
				return
			}
		}
	}()
	return ctx, func() { cancel(nil); <-done }
}

// maintain is the body of a pass, run under the lease.
func (r *Runner) maintain(ctx context.Context) (rep Report, err error) {
	now := r.now()
	day := 24 * time.Hour
	policy := store.PrunePolicy{
		MaxVersions:   r.cfg.Retention.HistoryMaxVersions,
		TrashCutoffMs: now.Add(-time.Duration(r.cfg.Retention.TrashDays) * day).UnixMilli(),
	}
	if r.cfg.Retention.HistoryDays > 0 { // 0 = no age limit
		policy.HistoryCutoffMs = now.Add(-time.Duration(r.cfg.Retention.HistoryDays) * day).UnixMilli()
	}
	stats, err := r.st.Prune(ctx, policy)
	if err != nil {
		return Report{}, fmt.Errorf("prune: %w", err)
	}
	rep = Report{VersionsPruned: stats.VersionsDeleted, FilesPurged: stats.FilesPurged}
	rep.ChunksDeleted, err = r.collectChunks(ctx, now.Add(-r.cfg.GCGrace).UnixMilli())
	if err != nil {
		return rep, fmt.Errorf("collect chunks: %w", err)
	}
	r.log.Info("maintenance done",
		"versions_pruned", rep.VersionsPruned, "files_purged", rep.FilesPurged, "chunks_deleted", rep.ChunksDeleted)
	if !r.cfg.LongRunning {
		// A pass on demand removes stale temp files now, and leaves the
		// orphan sweep to the server.
		r.sweepTemp(ctx)
		return rep, nil
	}
	if at, ok := r.claimSweep(ctx); ok {
		r.sweepTemp(ctx)
		r.sweepOrphans(ctx, at)
	}
	return rep, nil
}

// claimSweep reports whether this pass sweeps the blob directory, and the
// time it claimed: it sweeps when no server using the database has swept it
// in the last sweepInterval. The claim is recorded in the database before
// the sweep, so restarts do not each sweep, and a sweep cut short waits for
// the next slot. If the claim cannot be made, nothing is swept.
func (r *Runner) claimSweep(ctx context.Context) (at time.Time, ok bool) {
	at = r.sweepNow()
	ok, err := r.st.ClaimJobRun(ctx, sweepJob, at, sweepInterval)
	if err != nil {
		if ctx.Err() == nil {
			r.log.Warn("claim the blob sweep", "err", err)
		}
		return time.Time{}, false
	}
	return at, ok
}

// sweepTemp removes stale blob temp files if the blob store supports it. It
// runs under the lease, which the pass renews while the walk lasts. Failures
// are only wasted space, so they are logged rather than failing the pass.
func (r *Runner) sweepTemp(ctx context.Context) {
	sw, ok := r.blobs.(TempSweeper)
	if !ok {
		return
	}
	removed, err := sw.SweepTemp(ctx, staleTempAge)
	if removed > 0 {
		r.log.Info("swept stale blob temp files", "removed", removed)
	}
	if err != nil && ctx.Err() == nil {
		r.log.Warn("sweep blob temp files", "err", err)
	}
}

// errOrphanCap ends an orphan sweep that has deleted maxOrphanDeletes blobs.
var errOrphanCap = errors.New("orphan sweep cap reached")

// sweepOrphans reclaims blob files that no chunk row names, in two phases,
// if the blob store can list its blobs and the runner knows the chunk blob
// key shape. Such blobs are left by a blob delete that failed after its row
// was deleted (chunk GC, obsync admin user delete) or by a crash between an
// upload's blob write and its row insert. at is the time the sweep was
// claimed. Failures are logged, not returned: they only waste space.
//
// The sweep looks only at blobs last written more than the GC grace period
// ago (by the real clock) whose key has the upload path's shape. One with no
// chunk row is first recorded as a candidate in the database, as seen at at.
// It is deleted only when a later sweep of this same runner finds it still
// old and still without a row, and all of these hold:
//   - the sweep was claimed at least wait = max(GC grace, sweepInterval)
//     after the one that recorded it;
//   - the runner has existed for at least wait, by the monotonic clock, so
//     a forward step of the wall clock cannot shorten the wait;
//   - a client uploaded or touched a chunk in this database after the
//     candidate was recorded: the latest chunk activity
//     (store.LastChunkActivity) is later than both the candidate's first
//     sighting and the latest activity this runner's first sweep read. The
//     second comparison sets two touched_at values against each other, so
//     it holds even when touched_at was written by a clock ahead of this
//     process's (an export from a host whose clock is ahead);
//   - a re-check right before the delete still finds no row.
//
// Candidates that got a row, or that a complete walk no longer finds, are
// forgotten.
//
// Why a database that does not belong to the blob directory cannot cost
// blobs: a restore drill that points an old copy of the database (an export)
// at the live blob directory sees every blob uploaded since the copy as
// rowless. But the sweep only records those, and a drill with no clients
// syncing to it never deletes them however long it runs, since nothing
// touches a chunk in its database after it recorded them (maintenance only
// reads touched_at), whatever clock wrote the copy's touched_at. A one-off
// process (obsync admin maintenance run) does not sweep orphans at all, and
// candidates recorded by another runner (the live server, an earlier drill)
// start their wait over.
//
// Why this cannot delete a blob that has, or will get, a row: blob keys are
// unique per upload (syncsvc.blobKey), so the only row that can ever name a
// blob is the one inserted by the PutChunk that wrote it, right after the
// write; a re-upload of a stored chunk writes no file. What is left is a
// PutChunk that spends more than the grace period between its last write to
// the blob and its row insert, which chunk GC already assumes does not
// happen (it deletes chunks touched by an upload more than the grace period
// ago); the candidate wait and the re-check only add margin.
func (r *Runner) sweepOrphans(ctx context.Context, at time.Time) {
	sw, ok := r.blobs.(OrphanSweeper)
	if !ok || r.cfg.ChunkBlobKey == nil {
		return
	}
	known, active, ok := r.orphanSweepInputs(ctx)
	if !ok {
		return
	}
	if !r.activityRead {
		r.firstActivity, r.activityRead = active, true
	}
	wait := max(r.cfg.GCGrace, sweepInterval)
	s := &orphanSweep{r: r, now: at, wait: wait, room: r.maxOrphanCandidates - known,
		active: active, firstActive: r.firstActivity, upLongEnough: r.uptime() >= wait}
	err := s.walk(ctx, sw)
	if err == nil {
		// The walk saw every old blob: a candidate it did not see lost its
		// file (or got young again) and is not an orphan to wait on.
		_, err = r.st.DropOrphanCandidatesSeenBefore(ctx, s.now)
	}
	r.cfg.Metrics.OrphanBlobsDeleted(s.deleted)
	s.report(ctx, err)
}

// orphanSweepInputs reads what a sweep needs from the database: the number of
// recorded candidates and the latest chunk activity. ok is false if the sweep
// should not run, after logging why.
func (r *Runner) orphanSweepInputs(ctx context.Context) (known int, active time.Time, ok bool) {
	has, err := r.st.HasChunks(ctx)
	if err == nil && !has {
		// Blobs without a single chunk row look like a database that does
		// not belong to this blob directory, not like all of them being
		// orphaned.
		r.log.Warn("skipped the orphaned blob sweep: the database has no chunks")
		return 0, time.Time{}, false
	}
	if err == nil {
		known, err = r.st.CountOrphanCandidates(ctx)
	}
	if err == nil {
		active, _, err = r.st.LastChunkActivity(ctx)
	}
	if err != nil {
		if ctx.Err() == nil {
			r.log.Warn("sweep orphaned blobs", "err", err)
		}
		return 0, time.Time{}, false
	}
	return known, active, true
}

// orphanSweep is the state of one sweepOrphans.
type orphanSweep struct {
	r    *Runner
	now  time.Time     // when the sweep was claimed, by sweepNow
	wait time.Duration // how long a candidate waits before it is deleted
	room int           // new candidates the table may still take
	// active is the latest chunk activity in the database (zero if none),
	// by the store's clock; in a server both it and sweepNow are time.Now.
	active time.Time
	// firstActive is the latest chunk activity this runner's first sweep
	// read (zero if none). active must be later than it too, so touched_at
	// from a clock ahead of sweepNow (a copy of another host's database)
	// does not pass for activity without a client.
	firstActive time.Time
	// upLongEnough reports whether the runner has existed for wait.
	upLongEnough bool

	deleted, found int
	full           bool // a candidate was not recorded for lack of room
	// heldUptime and heldIdle count the candidates that waited long enough
	// by the sweep clock but were kept: the runner has not existed for the
	// wait, or no chunk activity followed their recording.
	heldUptime, heldIdle int
}

// check sorts one batch of old, upload-shaped blob keys: it forgets
// candidates that have a row, records the rowless ones as seen, and deletes
// those that have waited long enough.
func (s *orphanSweep) check(ctx context.Context, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	st := s.r.st
	named, err := st.BlobKeysExist(ctx, keys)
	if err != nil {
		return err
	}
	var rowless, withRow []string
	for _, k := range keys {
		if named[k] {
			withRow = append(withRow, k)
		} else {
			rowless = append(rowless, k)
		}
	}
	if len(withRow) > 0 {
		if err := st.DropOrphanCandidates(ctx, withRow); err != nil {
			return err
		}
	}
	if len(rowless) == 0 {
		return nil
	}
	known, err := st.OrphanCandidates(ctx, rowless)
	if err != nil {
		return err
	}
	seen, ripe := s.triage(rowless, known)
	if err := st.RecordOrphanCandidates(ctx, seen, s.r.holder, s.now); err != nil {
		return err
	}
	return s.delete(ctx, ripe)
}

// walk checks every old, upload-shaped blob key the blob store lists, in
// batches.
func (s *orphanSweep) walk(ctx context.Context, sw OrphanSweeper) error {
	r := s.r
	batch := make([]string, 0, orphanBatch)
	// Never consider a blob younger than a temp file the sweep may remove:
	// a Put does not go that long without writing.
	err := sw.WalkKeys(ctx, max(r.cfg.GCGrace, staleTempAge), func(key string) error {
		if !r.cfg.ChunkBlobKey(key) {
			return nil
		}
		batch = append(batch, key)
		if len(batch) < orphanBatch {
			return nil
		}
		err := s.check(ctx, batch)
		batch = batch[:0]
		return err
	})
	if err == nil {
		err = s.check(ctx, batch)
	}
	return err
}

// triage splits rowless keys into those to record as seen and those ripe for
// deletion.
func (s *orphanSweep) triage(rowless []string, known map[string]store.OrphanCandidate) (seen, ripe []string) {
	for _, k := range rowless {
		c, ok := known[k]
		switch {
		case ok && c.SeenBy == s.r.holder && s.now.Sub(c.FirstSeen) >= s.wait:
			seen = append(seen, k)
			if s.ripe(c) {
				ripe = append(ripe, k)
			}
		case ok: // waiting, or recorded by another runner: start over
			seen = append(seen, k)
		case s.room > 0:
			s.room--
			s.found++
			seen = append(seen, k)
		default:
			s.full = true
		}
	}
	return seen, ripe
}

// ripe reports whether a candidate that waited long enough by the sweep clock
// may be deleted, counting it as held back if not.
func (s *orphanSweep) ripe(c store.OrphanCandidate) bool {
	switch {
	case !s.upLongEnough: // the wall clock stepped forward
		s.heldUptime++
		return false
	case !s.active.After(c.FirstSeen), !s.active.After(s.firstActive): // nobody uses this database
		s.heldIdle++
		return false
	}
	return true
}

// delete deletes the ripe candidates that still have no row, up to the
// sweep's cap, and forgets them.
func (s *orphanSweep) delete(ctx context.Context, ripe []string) error {
	if len(ripe) == 0 {
		return nil
	}
	// Look again right before deleting.
	named, err := s.r.st.BlobKeysExist(ctx, ripe)
	if err != nil {
		return err
	}
	gone, err := s.deleteUnnamed(ctx, ripe, named)
	if len(gone) > 0 {
		if derr := s.r.st.DropOrphanCandidates(ctx, gone); derr != nil && err == nil {
			err = derr
		}
	}
	return err
}

// deleteUnnamed deletes the blobs of ripe that have no row, until the cap or
// the context ends it. It returns the keys to forget: those deleted and those
// that got a row.
func (s *orphanSweep) deleteUnnamed(ctx context.Context, ripe []string, named map[string]bool) ([]string, error) {
	var gone []string
	for _, k := range ripe {
		if named[k] {
			gone = append(gone, k) // got a row: not an orphan
			continue
		}
		if s.deleted >= s.r.maxOrphanDeletes {
			return gone, errOrphanCap
		}
		if err := ctx.Err(); err != nil { // the lease was lost, or the server stops
			return gone, err
		}
		if derr := s.r.blobs.Delete(ctx, k); derr != nil {
			s.r.log.Warn("delete orphaned blob", "blob_key", k, "err", derr)
			continue
		}
		s.deleted++
		gone = append(gone, k)
	}
	return gone, nil
}

// report logs what the sweep did: at WARN when it hit a cap or did more than
// orphanWarnAbove of something, since a database that does not belong to
// the blob directory looks like that.
func (s *orphanSweep) report(ctx context.Context, err error) {
	log := s.r.log
	capped := errors.Is(err, errOrphanCap)
	s.reportDeleted(capped)
	s.reportFound()
	if s.full {
		log.Warn("orphaned blob candidates not recorded: the table is full", "max", s.r.maxOrphanCandidates)
	}
	if s.heldUptime > 0 {
		log.Info("held back deleting orphaned blobs: this process has not run for their whole wait",
			"held", s.heldUptime, "wait", s.wait)
	}
	if s.heldIdle > 0 {
		log.Info("held back deleting orphaned blobs: no chunk was uploaded or committed in this database since they were found",
			"held", s.heldIdle)
	}
	if err != nil && !capped && ctx.Err() == nil {
		log.Warn("sweep orphaned blobs", "err", err)
	}
}

func (s *orphanSweep) reportDeleted(capped bool) {
	switch {
	case capped || s.deleted > orphanWarnAbove:
		s.r.log.Warn("deleted orphaned blobs", "removed", s.deleted, "capped", capped)
	case s.deleted > 0:
		s.r.log.Info("deleted orphaned blobs", "removed", s.deleted, "capped", false)
	}
}

func (s *orphanSweep) reportFound() {
	switch {
	case s.found > orphanWarnAbove:
		s.r.log.Warn("found blob files no chunk names; if this database belongs to this blob directory, "+
			"they are deleted a day or more from now", "found", s.found)
	case s.found > 0:
		s.r.log.Info("found blob files no chunk names; they are deleted a day or more from now", "found", s.found)
	}
}

func (r *Runner) collectChunks(ctx context.Context, cutoffMs int64) (int, error) {
	deleted := 0
	for i := 0; i < maxGCBatches; i++ {
		dead, err := r.st.DeadChunks(ctx, cutoffMs, gcBatch)
		if err != nil {
			return deleted, err
		}
		gone, err := r.st.DeleteDeadChunks(ctx, dead, cutoffMs)
		if err != nil {
			return deleted, err
		}
		for _, c := range gone {
			deleted++
			if err := r.blobs.Delete(ctx, c.BlobKey); err != nil {
				// The row is gone, so nothing can reach this blob; it is only wasted space.
				r.log.Warn("delete chunk blob", "blob_key", c.BlobKey, "err", err)
			}
		}
		if len(dead) < gcBatch {
			break
		}
	}
	return deleted, nil
}
