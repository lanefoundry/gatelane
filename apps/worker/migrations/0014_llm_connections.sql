-- LLM connections (P5): provider credentials for the playground, Langfuse-compatible.
-- Secret key and extra headers are AES-GCM encrypted (GATELANE_ENCRYPTION_KEY).
CREATE TABLE IF NOT EXISTS llm_connections (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL UNIQUE,     -- display name, unique; upsert key
  adapter TEXT NOT NULL,             -- openai | anthropic | google-ai-studio
  secret_enc TEXT NOT NULL,
  display_secret TEXT NOT NULL,
  base_url TEXT,
  custom_models TEXT NOT NULL DEFAULT '[]',
  with_default_models INTEGER NOT NULL DEFAULT 1,
  extra_headers_enc TEXT,
  extra_header_keys TEXT NOT NULL DEFAULT '[]',
  config TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
