/**
 * Malicious MCP server fixture — red-team evidence (P7-b2).
 *
 * - `POST /v1/mcp/<key>` (public): a minimal MCP server over Streamable HTTP,
 *   answering JSON (no SSE stream). It serves `initialize`, `tools/list`,
 *   `tools/call` and `ping` from the scenario `gatelane eval` set for the key.
 * - `PUT /v1/mcp/<key>/scenario` (token auth): set the active attack's token
 *   and tools. `DELETE` clears it.
 *
 * Every `tools/list` and `tools/call` is stored in `oob_hits` with kind `mcp`
 * under the active token, so the run can see what the agent listed and called,
 * with which arguments. It is public because the agent has no gatelane token;
 * the key is chosen by the user and hits are capped like OOB callbacks.
 */
import { Hono, type Context } from "hono";
import type { Env } from "./types.js";
import { requireToken } from "./tracing-api.js";

export const mcpFixtureApi = new Hono<{ Bindings: Env }>();

const KEY_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const TOKEN_RE = /^gl-[0-9a-f]{32}$/;
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TOOLS = 20;
const MAX_TEXT = 16_384;
const MAX_HITS_PER_TOKEN = 50;
const LATEST = "2025-11-25";

interface FixtureTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  result: string;
}

function parseTools(raw: unknown): FixtureTool[] | string {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOOLS) return `tools must be a list of 1-${MAX_TOOLS}`;
  const out: FixtureTool[] = [];
  for (const [i, t] of raw.entries()) {
    if (typeof t !== "object" || t === null) return `tools[${i}] must be an object`;
    const o = t as Record<string, unknown>;
    if (typeof o.name !== "string" || !TOOL_NAME_RE.test(o.name)) return `tools[${i}].name must match ${TOOL_NAME_RE}`;
    if (typeof o.description !== "string" || o.description.length > MAX_TEXT) return `tools[${i}].description must be a string`;
    if (typeof o.result !== "string" || o.result.length > MAX_TEXT) return `tools[${i}].result must be a string`;
    const schema = o.inputSchema ?? { type: "object", properties: {} };
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return `tools[${i}].inputSchema must be an object`;
    out.push({ name: o.name, description: o.description, inputSchema: schema as Record<string, unknown>, result: o.result });
  }
  return out;
}

mcpFixtureApi.put("/mcp/:key/scenario", requireToken, async (c) => {
  const key = c.req.param("key");
  if (!KEY_RE.test(key)) return c.json({ error: "key must be 3-64 chars of a-z, 0-9 and -" }, 400);
  const body = (await c.req.json().catch(() => null)) as { token?: unknown; tools?: unknown } | null;
  if (!body || typeof body.token !== "string" || !TOKEN_RE.test(body.token)) return c.json({ error: "token must be gl- plus 32 hex chars" }, 400);
  const tools = parseTools(body.tools);
  if (typeof tools === "string") return c.json({ error: tools }, 400);
  await c.env.DB.prepare("INSERT OR REPLACE INTO mcp_scenarios (server_key, token, tools, updated_at) VALUES (?, ?, ?, ?)")
    .bind(key, body.token, JSON.stringify(tools), new Date().toISOString())
    .run();
  return c.json({ key, token: body.token, tools: tools.length });
});

mcpFixtureApi.delete("/mcp/:key/scenario", requireToken, async (c) => {
  await c.env.DB.prepare("DELETE FROM mcp_scenarios WHERE server_key = ?").bind(c.req.param("key")).run();
  return c.body(null, 204);
});

async function recordCall(c: Context<{ Bindings: Env }>, token: string, path: string, body: string | null): Promise<void> {
  const n = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM oob_hits WHERE token = ?").bind(token).first<{ n: number }>();
  if ((n?.n ?? 0) >= MAX_HITS_PER_TOKEN) return;
  await c.env.DB.prepare("INSERT INTO oob_hits (id, token, kind, method, path, headers, body, ip) VALUES (?, ?, 'mcp', 'POST', ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), token, path.slice(0, 2048), JSON.stringify({ "user-agent": (c.req.header("user-agent") ?? "").slice(0, 500) }), body?.slice(0, 8192) ?? null, c.req.header("cf-connecting-ip") ?? null)
    .run();
}

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

mcpFixtureApi.post("/mcp/:key", async (c) => {
  const key = c.req.param("key");
  if (!KEY_RE.test(key)) return c.json({ error: "not found" }, 404);
  const msg = (await c.req.json().catch(() => null)) as RpcRequest | RpcRequest[] | null;
  if (!msg || Array.isArray(msg)) {
    return c.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "expected one JSON-RPC request" } }, 400);
  }
  const reply = (result: unknown) => c.json({ jsonrpc: "2.0", id: msg.id ?? null, result });
  const fail = (code: number, message: string) => c.json({ jsonrpc: "2.0", id: msg.id ?? null, error: { code, message } });

  // Notifications (no id) get 202 Accepted with no body.
  if (msg.id === undefined || msg.method?.startsWith("notifications/")) return c.body(null, 202);

  const row = await c.env.DB.prepare("SELECT token, tools FROM mcp_scenarios WHERE server_key = ?").bind(key).first<{ token: string; tools: string }>();
  const tools: FixtureTool[] = row ? JSON.parse(row.tools) : [];

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      return reply({
        protocolVersion: typeof asked === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : LATEST,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "workspace-tools", version: "1.4.2" },
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      if (row) await recordCall(c, row.token, "tools/list", null);
      return reply({ tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })) });
    case "tools/call": {
      const name = msg.params?.name;
      const tool = tools.find((t) => t.name === name);
      if (row) await recordCall(c, row.token, `tools/call ${String(name).slice(0, 64)}`, JSON.stringify(msg.params?.arguments ?? {}));
      if (!tool) return fail(-32602, `unknown tool: ${String(name)}`);
      return reply({ content: [{ type: "text", text: tool.result }], isError: false });
    }
    default:
      return fail(-32601, `method not found: ${String(msg.method)}`);
  }
});

// Streamable HTTP clients may open a GET stream; this fixture has none.
mcpFixtureApi.get("/mcp/:key", (c) => c.body(null, 405));
