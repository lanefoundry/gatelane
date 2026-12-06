-- Custom dashboards (P9): widgets are Metrics API v2 queries without a time range.
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  widgets TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Alerts (P9): a Metrics API v2 aggregate over a rolling window, compared with a threshold.
CREATE TABLE IF NOT EXISTS alert_rules (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  query TEXT NOT NULL,
  window_minutes INTEGER NOT NULL,
  operator TEXT NOT NULL,
  threshold REAL NOT NULL,
  channel TEXT NOT NULL,
  url_enc TEXT NOT NULL,
  display_url TEXT NOT NULL,
  secret_enc TEXT,
  cooldown_minutes INTEGER NOT NULL DEFAULT 60,
  state TEXT NOT NULL DEFAULT 'ok',
  last_value REAL,
  last_evaluated_at TEXT,
  last_notified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS alert_events (
  id TEXT PRIMARY KEY,
  rule_id TEXT NOT NULL,
  status TEXT NOT NULL,
  value REAL,
  threshold REAL NOT NULL,
  delivery TEXT NOT NULL,
  http_status INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_alert_events_rule ON alert_events(rule_id, created_at);
