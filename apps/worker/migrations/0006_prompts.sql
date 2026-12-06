-- Prompt management (P4), Langfuse-compatible.
--
-- A prompt is a name with immutable, auto-incrementing versions. Labels are
-- pointers to one version each (unique per name); `latest` is not stored, it
-- always resolves to the highest version. Tags apply to the whole prompt.
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  type TEXT NOT NULL,              -- text | chat
  prompt TEXT NOT NULL,            -- JSON: string (text) or message array (chat)
  config TEXT NOT NULL DEFAULT '{}',
  commit_message TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (name, version)
);
CREATE INDEX IF NOT EXISTS idx_prompts_name ON prompts(name);

CREATE TABLE IF NOT EXISTS prompt_labels (
  name TEXT NOT NULL,
  label TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (name, label)
);

CREATE TABLE IF NOT EXISTS prompt_tags (
  name TEXT PRIMARY KEY,
  tags TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_observations_prompt ON observations(prompt_name, prompt_version);
