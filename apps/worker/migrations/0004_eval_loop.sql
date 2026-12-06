-- Evaluation loop (Langfuse parity, P3): model prices, editable datasets,
-- score configs, annotation queues, online evaluators.

-- Custom model prices (USD per 1M tokens). Matched by regex against the
-- observation's model; these override the built-in price table.
CREATE TABLE IF NOT EXISTS model_prices (
  id TEXT PRIMARY KEY,
  model_pattern TEXT NOT NULL,
  input_per_million REAL NOT NULL DEFAULT 0,
  output_per_million REAL NOT NULL DEFAULT 0,
  start_date TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Editable datasets. Freeze one to get an immutable, content-addressed row in
-- `datasets` that the promotion gate can replay.
CREATE TABLE IF NOT EXISTS eval_datasets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS eval_dataset_items (
  id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL,
  input TEXT,
  expected_output TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  source_trace_id TEXT,
  source_observation_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (dataset_id) REFERENCES eval_datasets(id)
);
CREATE INDEX IF NOT EXISTS idx_eval_dataset_items_dataset ON eval_dataset_items(dataset_id);

-- Score configs: the allowed shape of a named score (range or categories).
CREATE TABLE IF NOT EXISTS score_configs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  data_type TEXT NOT NULL,
  min_value REAL,
  max_value REAL,
  categories TEXT,
  description TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS annotation_queues (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  score_config_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS annotation_queue_items (
  id TEXT PRIMARY KEY,
  queue_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  trace_id TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING',
  assigned_to TEXT,
  completed_by TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (queue_id, object_type, object_id),
  FOREIGN KEY (queue_id) REFERENCES annotation_queues(id)
);
CREATE INDEX IF NOT EXISTS idx_annotation_items_queue ON annotation_queue_items(queue_id, status);

-- Online LLM-as-judge evaluators, run by the cron trigger over new traces.
CREATE TABLE IF NOT EXISTS evaluators (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  filter TEXT NOT NULL DEFAULT '{}',
  sampling_rate REAL NOT NULL DEFAULT 1,
  delay_seconds INTEGER NOT NULL DEFAULT 30,
  prompt TEXT NOT NULL,
  score_name TEXT NOT NULL,
  score_data_type TEXT NOT NULL DEFAULT 'NUMERIC',
  judge_model TEXT,
  max_per_run INTEGER NOT NULL DEFAULT 50,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- One row per (evaluator, trace): makes evaluation idempotent and auditable.
-- ERROR rows are retried until `attempts` reaches the limit in online-eval.ts.
CREATE TABLE IF NOT EXISTS evaluator_jobs (
  evaluator_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  score_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (evaluator_id, trace_id)
);
CREATE INDEX IF NOT EXISTS idx_evaluator_jobs_created ON evaluator_jobs(created_at);

-- Scores record which config validated them and which queue they came from.
ALTER TABLE scores ADD COLUMN config_id TEXT;
ALTER TABLE scores ADD COLUMN queue_id TEXT;
