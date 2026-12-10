-- At-most-once queue jobs: a job's key (one per Discord event) is claimed before it runs, so a
-- gateway replay or a rare queue redelivery is dropped. The hourly cron deletes day-old rows.
CREATE TABLE job_claims (
  key TEXT PRIMARY KEY,
  claimed_at TEXT NOT NULL
);
CREATE INDEX job_claims_claimed_at ON job_claims (claimed_at);
