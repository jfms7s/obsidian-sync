package store

import (
	"context"
	"database/sql"
	"fmt"
	"time"
)

// OrphanCandidate is a blob file that the maintenance runner's sweep found
// with no chunk row naming it. The runner deletes it only after it has been
// a candidate for a while (see jobs.Runner).
type OrphanCandidate struct {
	FirstSeen time.Time // when SeenBy recorded it
	SeenBy    string    // the maintenance runner that recorded it
}

// OrphanCandidates returns the recorded candidates among keys; keys that are
// not candidates are absent from the map.
func (s *Store) OrphanCandidates(ctx context.Context, keys []string) (map[string]OrphanCandidate, error) {
	found := make(map[string]OrphanCandidate)
	err := s.queryByKeys(ctx, `SELECT blob_key, first_seen, seen_by FROM orphan_candidates WHERE blob_key IN `, keys,
		func(rows *sql.Rows) error {
			var k string
			var ms int64
			var c OrphanCandidate
			if err := rows.Scan(&k, &ms, &c.SeenBy); err != nil {
				return err
			}
			c.FirstSeen = time.UnixMilli(ms).UTC()
			found[k] = c
			return nil
		})
	if err != nil {
		return nil, fmt.Errorf("look up orphan candidates: %w", err)
	}
	return found, nil
}

// RecordOrphanCandidates records that holder's sweep at at saw keys without
// a chunk row. A key holder recorded before keeps its FirstSeen; a new key,
// or one another holder recorded, gets FirstSeen = at and SeenBy = holder.
func (s *Store) RecordOrphanCandidates(ctx context.Context, keys []string, holder string, at time.Time) error {
	if len(keys) == 0 {
		return nil
	}
	ms := at.UnixMilli()
	err := s.withTx(ctx, func(tx *sql.Tx) error {
		for _, k := range keys {
			if _, err := tx.ExecContext(ctx,
				`INSERT INTO orphan_candidates (blob_key, first_seen, seen_at, seen_by) VALUES (?, ?, ?, ?)
				 ON CONFLICT (blob_key) DO UPDATE SET
				   first_seen = CASE WHEN orphan_candidates.seen_by = excluded.seen_by
				                     THEN orphan_candidates.first_seen ELSE excluded.first_seen END,
				   seen_at = excluded.seen_at,
				   seen_by = excluded.seen_by`,
				k, ms, ms, holder); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return fmt.Errorf("record orphan candidates: %w", err)
	}
	return nil
}

// DropOrphanCandidates forgets keys as candidates.
func (s *Store) DropOrphanCandidates(ctx context.Context, keys []string) error {
	err := inKeyBatches(keys, func(marks string, args []any) error {
		//nolint:gosec // G202: only placeholders are concatenated; the keys are bound as arguments
		_, err := s.db.ExecContext(ctx, `DELETE FROM orphan_candidates WHERE blob_key IN `+marks, args...)
		return err
	})
	if err != nil {
		return fmt.Errorf("drop orphan candidates: %w", err)
	}
	return nil
}

// DropOrphanCandidatesSeenBefore forgets the candidates no sweep has seen
// since at, and returns how many it forgot.
func (s *Store) DropOrphanCandidatesSeenBefore(ctx context.Context, at time.Time) (int, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM orphan_candidates WHERE seen_at < ?`, at.UnixMilli())
	if err != nil {
		return 0, fmt.Errorf("drop unseen orphan candidates: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("drop unseen orphan candidates: %w", err)
	}
	return int(n), nil
}

// CountOrphanCandidates returns how many candidates are recorded.
func (s *Store) CountOrphanCandidates(ctx context.Context) (int, error) {
	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM orphan_candidates`).Scan(&n); err != nil {
		return 0, fmt.Errorf("count orphan candidates: %w", err)
	}
	return n, nil
}

// ClaimJobRun records that the named job runs at at and returns true, unless
// it last ran less than every before at; then it changes nothing and returns
// false. A last run more than every after at (the clock was set back) does
// not hold the job off.
func (s *Store) ClaimJobRun(ctx context.Context, name string, at time.Time, every time.Duration) (bool, error) {
	ms, gap := at.UnixMilli(), every.Milliseconds()
	res, err := s.db.ExecContext(ctx,
		`INSERT INTO job_runs (name, ran_at) VALUES (?, ?)
		 ON CONFLICT (name) DO UPDATE SET ran_at = excluded.ran_at
		 WHERE excluded.ran_at >= job_runs.ran_at + ? OR excluded.ran_at < job_runs.ran_at - ?`,
		name, ms, gap, gap)
	if err != nil {
		return false, fmt.Errorf("claim job run: %w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("claim job run: %w", err)
	}
	return n == 1, nil
}
