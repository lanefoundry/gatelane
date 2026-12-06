-- Multi-project (M1): projects, per-project API keys, and project scope for
-- tracing, dashboards and alerts. Existing rows belong to the `default` project.

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
INSERT OR IGNORE INTO projects (id, name) VALUES ('default', 'default');

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  public_key TEXT NOT NULL UNIQUE,
  secret_hash TEXT NOT NULL UNIQUE,   -- SHA-256 hex of the secret key; the secret itself is never stored
  secret_hint TEXT NOT NULL,          -- last 4 characters, to tell keys apart
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_api_keys_project ON api_keys(project_id);

ALTER TABLE traces ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE observations ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE scores ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE dashboards ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';
ALTER TABLE alert_rules ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';

CREATE INDEX IF NOT EXISTS idx_traces_project_ts ON traces(project_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_observations_project_start ON observations(project_id, start_time);
CREATE INDEX IF NOT EXISTS idx_scores_project_ts ON scores(project_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_dashboards_project ON dashboards(project_id);
CREATE INDEX IF NOT EXISTS idx_alert_rules_project ON alert_rules(project_id);
