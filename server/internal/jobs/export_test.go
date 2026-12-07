package jobs

import (
	"time"

	"github.com/jfms7s/obsidian-sync/server/internal/blob"
)

// SetLeaseRenew makes r renew its pass lease every d instead of every
// passLeaseRenew, so a test need not wait minutes for a renewal.
func SetLeaseRenew(r *Runner, d time.Duration) { r.leaseRenew = d }

// PassLeaseTTL is how long one acquisition or renewal of a pass's lease lasts.
const PassLeaseTTL = passLeaseTTL

// SetMaxOrphanDeletes caps how many orphaned blobs one sweep of r deletes.
func SetMaxOrphanDeletes(r *Runner, n int) { r.maxOrphanDeletes = n }

// SetMaxOrphanCandidates caps how many orphan candidates r keeps recorded.
func SetMaxOrphanCandidates(r *Runner, n int) { r.maxOrphanCandidates = n }

// SetSweepClock makes r take the blob sweep's time from now instead of the
// real clock.
func SetSweepClock(r *Runner, now func() time.Time) { r.sweepNow = now }

// OrphanBatch is how many keys the orphan sweep checks for rows at a time.
const OrphanBatch = orphanBatch

// SetBlobs swaps r's blob store, keeping r (and its identity as the holder
// of orphan candidates).
func SetBlobs(r *Runner, b blob.Store) { r.blobs = b }

// SetUptime makes r take how long it has existed from uptime instead of the
// monotonic clock.
func SetUptime(r *Runner, uptime func() time.Duration) { r.uptime = uptime }

// SweepJob names the blob sweep in the database's job_runs table.
const SweepJob = sweepJob
