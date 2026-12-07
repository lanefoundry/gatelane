-- Dataset item ids are unique per project, not instance-wide (Langfuse
-- semantics: POST with an existing id updates that item). Before this, a
-- global primary key let one project probe another project's item ids (409).
--
-- Only the child table is rebuilt; eval_datasets keeps its rows, so the
-- dataset_id foreign key never points at a dropped parent.
CREATE TABLE eval_dataset_items_new (
  id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT 'default',
  dataset_id TEXT NOT NULL,
  input TEXT,
  expected_output TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  source_trace_id TEXT,
  source_observation_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, id),
  FOREIGN KEY (dataset_id) REFERENCES "eval_datasets"(id)
);
INSERT INTO eval_dataset_items_new (id, project_id, dataset_id, input, expected_output, metadata, source_trace_id,
                                    source_observation_id, status, created_at, updated_at)
  SELECT i.id, d.project_id, i.dataset_id, i.input, i.expected_output, i.metadata, i.source_trace_id,
         i.source_observation_id, i.status, i.created_at, i.updated_at
  FROM eval_dataset_items i JOIN eval_datasets d ON d.id = i.dataset_id;
DROP TABLE eval_dataset_items;
ALTER TABLE eval_dataset_items_new RENAME TO eval_dataset_items;
CREATE INDEX IF NOT EXISTS idx_eval_dataset_items_dataset ON eval_dataset_items(dataset_id);
