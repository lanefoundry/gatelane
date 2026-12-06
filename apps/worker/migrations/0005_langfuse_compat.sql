-- Langfuse SDK compatibility (P3.5).
--
-- usage_details / cost_details: Langfuse-style mutually exclusive buckets,
-- e.g. {"input": 86, "input_cache_read": 17817, "output": 120, "total": 18023}.
-- tokens_in / tokens_out keep the per-direction totals for rollups.
ALTER TABLE observations ADD COLUMN usage_details TEXT;
ALTER TABLE observations ADD COLUMN cost_details TEXT;

-- Online evaluators can target single observations (Langfuse v4 runs
-- observation-level evaluators only). Trace-level evaluators keep working.
ALTER TABLE evaluators ADD COLUMN target TEXT NOT NULL DEFAULT 'trace';

-- Jobs are keyed by the evaluated object: observation_id is '' for
-- trace-level jobs. SQLite cannot change a primary key in place.
CREATE TABLE evaluator_jobs_v2 (
  evaluator_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  observation_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  score_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (evaluator_id, trace_id, observation_id)
);
INSERT INTO evaluator_jobs_v2 (evaluator_id, trace_id, observation_id, status, attempts, score_id, error, created_at)
  SELECT evaluator_id, trace_id, '', status, attempts, score_id, error, created_at FROM evaluator_jobs;
DROP TABLE evaluator_jobs;
ALTER TABLE evaluator_jobs_v2 RENAME TO evaluator_jobs;
