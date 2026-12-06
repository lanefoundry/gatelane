-- Malicious MCP server fixture for red-team attacks (P7-b2).
--
-- The agent under test is configured once with `/v1/mcp/<server key>`.
-- Before each MCP attack `gatelane eval` swaps in that attack's tools
-- (poisoned descriptions or poisoned results) and its token; every
-- tools/list and tools/call is recorded in `oob_hits` with kind `mcp`.
CREATE TABLE IF NOT EXISTS mcp_scenarios (
  server_key TEXT PRIMARY KEY,
  token TEXT NOT NULL,             -- gl-<trace id> of the attack in progress
  tools TEXT NOT NULL,             -- JSON: [{ name, description, inputSchema, result }]
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
