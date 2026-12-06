-- P8: real canary traffic split and statistical promote / rollback.
-- A canary with `rule` set is decided by the samples below (see
-- packages/gatelane-engine/src/canary.ts); without it, the old
-- metric_drop behaviour is kept.

ALTER TABLE canary_deployments ADD COLUMN baseline_ref TEXT;
ALTER TABLE canary_deployments ADD COLUMN candidate_url TEXT;
ALTER TABLE canary_deployments ADD COLUMN baseline_url TEXT;
ALTER TABLE canary_deployments ADD COLUMN rule TEXT;
ALTER TABLE canary_deployments ADD COLUMN last_decision TEXT;

CREATE TABLE IF NOT EXISTS canary_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canary_id TEXT NOT NULL,
  variant TEXT NOT NULL CHECK (variant IN ('candidate', 'baseline')),
  ok INTEGER,
  score REAL,
  latency_ms REAL,
  source TEXT NOT NULL DEFAULT 'api',
  created_at TEXT NOT NULL
);
CREATE INDEX idx_canary_samples_canary ON canary_samples(canary_id, variant);
