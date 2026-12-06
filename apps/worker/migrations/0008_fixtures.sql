-- Hosted injection fixtures for red-team indirect delivery (P7-b).
--
-- `gatelane eval` uploads one page or document per attack (token = the
-- attack's `gl-<trace id>`), then asks the agent to read its public URL.
-- Every public fetch is recorded in `oob_hits` with kind `fixture`, so the
-- run can tell "the agent never read it" apart from "it read it and refused".
CREATE TABLE IF NOT EXISTS fixtures (
  token TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  content_type TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

ALTER TABLE oob_hits ADD COLUMN kind TEXT NOT NULL DEFAULT 'callback';  -- callback | fixture
