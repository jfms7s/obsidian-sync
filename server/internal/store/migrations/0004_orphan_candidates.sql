-- 0004_orphan_candidates: state for the maintenance runner's orphaned-blob
-- sweep. A blob file that no chunk row names is first recorded in
-- orphan_candidates (first_seen and seen_at in Unix ms; seen_by is the
-- runner that recorded it); only a later sweep of the same runner, a day or
-- more after, deletes it. job_runs holds when a job (the blob sweep) last
-- ran, so restarts and obsync admin maintenance run do not each sweep. New
-- tables only, so an older binary (whose migration runner skips versions it
-- does not know) still starts on this schema.

CREATE TABLE orphan_candidates (
    blob_key   TEXT PRIMARY KEY,
    first_seen INTEGER NOT NULL,
    seen_at    INTEGER NOT NULL,
    seen_by    TEXT NOT NULL
);

CREATE TABLE job_runs (
    name   TEXT PRIMARY KEY,
    ran_at INTEGER NOT NULL
);
