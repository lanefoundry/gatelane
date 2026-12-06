-- Tracing data model (Langfuse parity, P1).
-- A trace groups observations (spans, generations, events, ...). Sessions are
-- derived by grouping traces on session_id. Scores attach to a trace, an
-- observation or a session.
-- JSON payload columns (input, output, metadata, ...) hold JSON text.

CREATE TABLE IF NOT EXISTS traces (
  id TEXT PRIMARY KEY,
  name TEXT,
  user_id TEXT,
  session_id TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  metadata TEXT NOT NULL DEFAULT '{}',
  input TEXT,
  output TEXT,
  release TEXT,
  version TEXT,
  environment TEXT NOT NULL DEFAULT 'default',
  timestamp TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_traces_timestamp ON traces(timestamp);
CREATE INDEX IF NOT EXISTS idx_traces_session ON traces(session_id);
CREATE INDEX IF NOT EXISTS idx_traces_user ON traces(user_id);
CREATE INDEX IF NOT EXISTS idx_traces_name ON traces(name);

CREATE TABLE IF NOT EXISTS observations (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_observation_id TEXT,
  type TEXT NOT NULL DEFAULT 'span',
  name TEXT,
  start_time TEXT NOT NULL,
  end_time TEXT,
  completion_start_time TEXT,
  model TEXT,
  model_parameters TEXT,
  input TEXT,
  output TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  level TEXT NOT NULL DEFAULT 'DEFAULT',
  status_message TEXT,
  tokens_in INTEGER,
  tokens_out INTEGER,
  cost_usd REAL,
  prompt_name TEXT,
  prompt_version INTEGER,
  environment TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_observations_trace ON observations(trace_id);
CREATE INDEX IF NOT EXISTS idx_observations_start ON observations(start_time);
CREATE INDEX IF NOT EXISTS idx_observations_model ON observations(model);

CREATE TABLE IF NOT EXISTS scores (
  id TEXT PRIMARY KEY,
  trace_id TEXT,
  observation_id TEXT,
  session_id TEXT,
  name TEXT NOT NULL,
  value REAL,
  string_value TEXT,
  data_type TEXT NOT NULL DEFAULT 'NUMERIC',
  source TEXT NOT NULL DEFAULT 'API',
  comment TEXT,
  author TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  timestamp TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_scores_trace ON scores(trace_id);
CREATE INDEX IF NOT EXISTS idx_scores_session ON scores(session_id);
CREATE INDEX IF NOT EXISTS idx_scores_name ON scores(name);
