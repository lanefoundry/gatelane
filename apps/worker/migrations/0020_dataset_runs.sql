-- Dataset runs (Langfuse "dataset runs" / experiments): one run is one pass of
-- an application version over an eval dataset. Each run item links a dataset
-- item to the trace (and optionally the observation) the app produced for it,
-- so runs can be compared by latency, cost and scores of those traces.
--
-- Run names are unique per dataset; POST /api/public/dataset-run-items creates
-- the run on first use. No foreign keys: rows are removed explicitly with the
-- run / dataset, and D1 table rebuilds stay free of FK ordering constraints.
CREATE TABLE IF NOT EXISTS dataset_runs (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT 'default',
  dataset_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, id),
  UNIQUE (project_id, dataset_id, name)
);

CREATE TABLE IF NOT EXISTS dataset_run_items (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT 'default',
  run_id TEXT NOT NULL,
  dataset_item_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  observation_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, id)
);
CREATE INDEX IF NOT EXISTS idx_dataset_run_items_run ON dataset_run_items(project_id, run_id);
CREATE INDEX IF NOT EXISTS idx_dataset_run_items_item ON dataset_run_items(project_id, dataset_item_id);
