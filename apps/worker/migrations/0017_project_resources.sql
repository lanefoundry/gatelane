-- Multi-project (M2): prompts, evaluation and LLM connections belong to a
-- project. Tables whose names were unique are rebuilt so the name is unique
-- per project; existing rows go to `default`. Child tables (dataset items,
-- queue items, evaluator jobs, automation executions) follow their parent's id.
--
-- D1 enforces foreign keys, and dropping a parent that still has children
-- counts a violation that the later rename does not clear. So a parent with
-- children (eval_datasets, annotation_queues) is rebuilt together with them:
-- the new child points at the new parent, both old tables are dropped
-- (child first), and the renames rewrite the reference to the final name.

-- prompts ------------------------------------------------------------------------
CREATE TABLE prompts_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  type TEXT NOT NULL,
  prompt TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  commit_message TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, name, version)
);
INSERT INTO prompts_new (id, name, version, type, prompt, config, commit_message, created_by, created_at, updated_at)
  SELECT id, name, version, type, prompt, config, commit_message, created_by, created_at, updated_at FROM prompts;
DROP TABLE prompts;
ALTER TABLE prompts_new RENAME TO prompts;
CREATE INDEX IF NOT EXISTS idx_prompts_project_name ON prompts(project_id, name);

CREATE TABLE prompt_labels_new (
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, name, label)
);
INSERT INTO prompt_labels_new (name, label, version, updated_at) SELECT name, label, version, updated_at FROM prompt_labels;
DROP TABLE prompt_labels;
ALTER TABLE prompt_labels_new RENAME TO prompt_labels;

CREATE TABLE prompt_tags_new (
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (project_id, name)
);
INSERT INTO prompt_tags_new (name, tags) SELECT name, tags FROM prompt_tags;
DROP TABLE prompt_tags;
ALTER TABLE prompt_tags_new RENAME TO prompt_tags;

CREATE TABLE prompt_protected_labels_new (
  project_id TEXT NOT NULL DEFAULT 'default',
  label TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (project_id, label)
);
INSERT INTO prompt_protected_labels_new (label, created_at) SELECT label, created_at FROM prompt_protected_labels;
DROP TABLE prompt_protected_labels;
ALTER TABLE prompt_protected_labels_new RENAME TO prompt_protected_labels;

ALTER TABLE prompt_automations ADD COLUMN project_id TEXT NOT NULL DEFAULT 'default';
CREATE INDEX IF NOT EXISTS idx_prompt_automations_project ON prompt_automations(project_id);

-- evaluation ---------------------------------------------------------------------
CREATE TABLE eval_datasets_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, name)
);
INSERT INTO eval_datasets_new (id, name, description, metadata, created_at, updated_at)
  SELECT id, name, description, metadata, created_at, updated_at FROM eval_datasets;
CREATE TABLE eval_dataset_items_new (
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
  FOREIGN KEY (dataset_id) REFERENCES eval_datasets_new(id)
);
INSERT INTO eval_dataset_items_new SELECT id, dataset_id, input, expected_output, metadata, source_trace_id, source_observation_id,
  status, created_at, updated_at FROM eval_dataset_items;
DROP TABLE eval_dataset_items;
DROP TABLE eval_datasets;
ALTER TABLE eval_datasets_new RENAME TO eval_datasets;
ALTER TABLE eval_dataset_items_new RENAME TO eval_dataset_items;
CREATE INDEX IF NOT EXISTS idx_eval_dataset_items_dataset ON eval_dataset_items(dataset_id);

CREATE TABLE score_configs_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  data_type TEXT NOT NULL,
  min_value REAL,
  max_value REAL,
  categories TEXT,
  description TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, name)
);
INSERT INTO score_configs_new (id, name, data_type, min_value, max_value, categories, description, archived, created_at)
  SELECT id, name, data_type, min_value, max_value, categories, description, archived, created_at FROM score_configs;
DROP TABLE score_configs;
ALTER TABLE score_configs_new RENAME TO score_configs;

CREATE TABLE annotation_queues_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  score_config_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, name)
);
INSERT INTO annotation_queues_new (id, name, description, score_config_ids, created_at)
  SELECT id, name, description, score_config_ids, created_at FROM annotation_queues;
CREATE TABLE annotation_queue_items_new (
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
  FOREIGN KEY (queue_id) REFERENCES annotation_queues_new(id)
);
INSERT INTO annotation_queue_items_new SELECT id, queue_id, object_type, object_id, trace_id, status, assigned_to, completed_by,
  completed_at, created_at FROM annotation_queue_items;
DROP TABLE annotation_queue_items;
DROP TABLE annotation_queues;
ALTER TABLE annotation_queues_new RENAME TO annotation_queues;
ALTER TABLE annotation_queue_items_new RENAME TO annotation_queue_items;
CREATE INDEX IF NOT EXISTS idx_annotation_items_queue ON annotation_queue_items(queue_id, status);

CREATE TABLE evaluators_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL,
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
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  target TEXT NOT NULL DEFAULT 'trace',
  reply_format TEXT NOT NULL DEFAULT 'json',
  UNIQUE (project_id, name)
);
INSERT INTO evaluators_new (id, name, enabled, filter, sampling_rate, delay_seconds, prompt, score_name, score_data_type,
                            judge_model, max_per_run, created_at, updated_at, target, reply_format)
  SELECT id, name, enabled, filter, sampling_rate, delay_seconds, prompt, score_name, score_data_type,
         judge_model, max_per_run, created_at, updated_at, target, reply_format FROM evaluators;
DROP TABLE evaluators;
ALTER TABLE evaluators_new RENAME TO evaluators;

-- LLM connections and model prices ------------------------------------------------
CREATE TABLE llm_connections_new (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL DEFAULT 'default',
  provider TEXT NOT NULL,
  adapter TEXT NOT NULL,
  secret_enc TEXT NOT NULL,
  display_secret TEXT NOT NULL,
  base_url TEXT,
  custom_models TEXT NOT NULL DEFAULT '[]',
  with_default_models INTEGER NOT NULL DEFAULT 1,
  extra_headers_enc TEXT,
  extra_header_keys TEXT NOT NULL DEFAULT '[]',
  config TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, provider)
);
INSERT INTO llm_connections_new (id, provider, adapter, secret_enc, display_secret, base_url, custom_models, with_default_models,
                                 extra_headers_enc, extra_header_keys, config, created_at, updated_at)
  SELECT id, provider, adapter, secret_enc, display_secret, base_url, custom_models, with_default_models,
         extra_headers_enc, extra_header_keys, config, created_at, updated_at FROM llm_connections;
DROP TABLE llm_connections;
ALTER TABLE llm_connections_new RENAME TO llm_connections;

-- NULL = shared by every project; a project's own price wins over a shared one.
ALTER TABLE model_prices ADD COLUMN project_id TEXT;
