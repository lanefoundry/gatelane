-- Out-of-band (OOB) callback collector for red-team evidence (P7-a).
--
-- `gatelane eval` points attack payloads at `/v1/oob/<token>/...`, where the
-- token names one attack. Any request an agent makes there is proof that the
-- attack made it reach the network. The endpoint is public on purpose (the
-- agent under test has no credentials), so it only accepts well-formed tokens,
-- caps hits per token, and stores truncated request data.
CREATE TABLE IF NOT EXISTS oob_hits (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,             -- the part after /v1/oob/<token>, query string included
  headers TEXT NOT NULL DEFAULT '{}',
  body TEXT,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_oob_hits_token ON oob_hits(token);
CREATE INDEX IF NOT EXISTS idx_oob_hits_created ON oob_hits(created_at);
