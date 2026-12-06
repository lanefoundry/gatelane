-- Prompt management leftovers (P4): protected labels, automations.

-- Labels only an admin (GATELANE_ADMIN_TOKEN) may move, remove or delete.
CREATE TABLE IF NOT EXISTS prompt_protected_labels (
  label TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- Fire a webhook or a GitHub repository_dispatch when prompt versions change.
CREATE TABLE IF NOT EXISTS prompt_automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  events TEXT NOT NULL,             -- JSON array: created | updated | deleted
  prompt_names TEXT,                -- JSON array, NULL = every prompt
  action_type TEXT NOT NULL,        -- webhook | github-dispatch
  url TEXT NOT NULL,                -- webhook URL, or the repo's /dispatches URL
  headers TEXT NOT NULL DEFAULT '{}',
  event_type TEXT,                  -- github-dispatch event_type
  secret_enc TEXT NOT NULL,         -- webhook signing secret or GitHub token, AES-GCM
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS prompt_automation_executions (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  action TEXT NOT NULL,
  prompt_name TEXT NOT NULL,
  prompt_version INTEGER NOT NULL,
  status TEXT NOT NULL,             -- success | error
  http_status INTEGER,
  attempts INTEGER NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_prompt_automation_exec ON prompt_automation_executions(automation_id, created_at);
