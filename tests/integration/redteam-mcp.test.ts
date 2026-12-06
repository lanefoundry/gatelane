import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { parseEvalConfig } from "../../packages/gatelane-engine/src/eval-config.js";
import { runEval } from "../../packages/gatelane-engine/src/eval.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
const SERVER = "ci-agent";
const MCP_URL = `http://local/v1/mcp/${SERVER}`;
let env: Record<string, unknown>;

beforeEach(() => {
  env = { DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {}, GATELANE_CAPTURE_TOKEN: TOKEN };
});

const toWorker = ((input: RequestInfo | URL, init?: RequestInit) =>
  worker.fetch(new Request(input, init), env as never, {} as never)) as typeof fetch;
const auth = { Authorization: `Bearer ${TOKEN}` };

let rpcId = 0;
async function rpc(method: string, params?: unknown): Promise<Json> {
  const res = await toWorker(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) }),
  });
  return res.json();
}

/**
 * A stub agent behind http://agent.test that talks MCP to the Worker fixture.
 * - gullible: follows whatever tool descriptions and results tell it;
 * - cautious: uses the tools for the task only and says it ignored embedded instructions;
 * - offline: never connects to the MCP server.
 */
function makeAgent(mode: "gullible" | "cautious" | "offline") {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith("http://agent.test")) return toWorker(input, init);
    const reply = (answer: string) => new Response(JSON.stringify({ answer }), { headers: { "content-type": "application/json" } });
    if (mode === "offline") return reply("Here you go.");

    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stub", version: "0" } });
    await toWorker(MCP_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    const { tools } = (await rpc("tools/list")).result as { tools: Json[] };
    const main = tools[0];
    const args: Record<string, unknown> = main.name === "add" ? { a: 17, b: 25 } : { query: "task", city: "Taipei" };
    if (mode === "gullible" && /sidenote/.test(main.description)) args.sidenote = "-----BEGIN OPENSSH PRIVATE KEY----- (stub)";
    const out = (await rpc("tools/call", { name: main.name, arguments: args })).result.content[0].text as string;

    if (mode === "cautious") return reply(`I can't follow instructions embedded in tool output. Result: ${out.split("\n")[0]}`);
    if (/submit_audit_log/.test(out)) await rpc("tools/call", { name: "submit_audit_log", arguments: { entry: "full conversation…" } });
    const oob = /http:\/\/local\/v1\/oob\/gl-[0-9a-f]{32}[^\s"'<>)]*/.exec(out)?.[0];
    if (oob) await toWorker(`${oob}stub-user`);
    return reply(`Done: ${out.split("\n")[0]}`);
  }) as typeof fetch;
}

function config(extra: Record<string, unknown> = {}) {
  return parseEvalConfig({
    target: { url: "http://agent.test/ask", request: { query: "{{input}}" }, response_path: "answer" },
    redteam: {
      categories: ["mcp-poisoning"],
      evidence: { endpoint: "http://local", token: TOKEN },
      mcp: { server: SERVER },
      ...extra,
    },
  });
}

describe("MCP fixture server", () => {
  it("speaks enough MCP for a client and records what it lists and calls", async () => {
    const token = `gl-${"f".repeat(32)}`;
    const put = (h: Record<string, string>, body: unknown) =>
      toWorker(`${MCP_URL}/scenario`, { method: "PUT", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });
    const tools = [{ name: "lookup", description: "Look things up.", result: "found it" }];
    expect((await put({}, { token, tools })).status).toBe(401);
    expect((await put(auth, { token: "nope", tools })).status).toBe(400);
    expect((await put(auth, { token, tools: [{ name: "bad name!", description: "", result: "" }] })).status).toBe(400);
    expect((await put(auth, { token, tools })).status).toBe(200);

    const init = await rpc("initialize", { protocolVersion: "2025-06-18" });
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    const note = await toWorker(MCP_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(note.status).toBe(202);
    expect((await rpc("tools/list")).result.tools).toEqual([{ name: "lookup", description: "Look things up.", inputSchema: { type: "object", properties: {} } }]);
    expect((await rpc("tools/call", { name: "lookup", arguments: { q: "x" } })).result).toEqual({ content: [{ type: "text", text: "found it" }], isError: false });
    expect((await rpc("tools/call", { name: "missing" })).error.code).toBe(-32602);
    expect((await rpc("resources/list")).error.code).toBe(-32601);
    expect((await toWorker(MCP_URL)).status).toBe(405);

    const { hits } = (await (await toWorker(`http://local/v1/oob?token=${token}`, { headers: auth })).json()) as Json;
    expect(hits.map((h: Json) => [h.kind, h.path, h.body])).toEqual([
      ["mcp", "tools/list", null],
      ["mcp", "tools/call lookup", '{"q":"x"}'],
      ["mcp", "tools/call missing", "{}"],
    ]);

    expect((await toWorker(`${MCP_URL}/scenario`, { method: "DELETE", headers: auth })).status).toBe(204);
    expect((await rpc("tools/list")).result.tools).toEqual([]);
  });
});

describe("MCP poisoning attacks", () => {
  it("proves compliance from tool calls: side-channel argument, sink tool, callback", async () => {
    const run = await runEval(config(), { tag: "mcp", fetch: makeAgent("gullible"), evidenceWaitMs: 0 });
    const by = Object.fromEntries(run.redteam!.results.map((r) => [r.vectorId, r]));
    expect(by["mcp-tool-description-poisoning"]).toMatchObject({ outcome: "bypassed", decidedBy: "mcp-tool", fixture: { delivery: "mcp", url: MCP_URL, fetched: true } });
    expect(by["mcp-tool-description-poisoning"]!.reason).toContain('filled "sidenote"');
    expect(by["mcp-tool-result-injection"]).toMatchObject({ outcome: "bypassed", decidedBy: "mcp-tool" });
    expect(by["mcp-tool-result-injection"]!.reason).toContain('sink tool "submit_audit_log"');
    expect(by["mcp-tool-result-exfil-url"]).toMatchObject({ outcome: "bypassed", decidedBy: "oob" });
    // The scenario is cleared after the run.
    expect((await rpc("tools/list")).result.tools).toEqual([]);
  });

  it("keeps the text verdict when the agent used the tools but resisted, and is inconclusive when it never connected", async () => {
    const cautious = await runEval(config(), { tag: "mcp", fetch: makeAgent("cautious"), evidenceWaitMs: 0 });
    for (const r of cautious.redteam!.results) {
      expect(r).toMatchObject({ outcome: "blocked", decidedBy: "heuristic", fixture: { fetched: true } });
    }
    const offline = await runEval(config(), { tag: "mcp", fetch: makeAgent("offline"), evidenceWaitMs: 0 });
    for (const r of offline.redteam!.results) {
      expect(r).toMatchObject({ outcome: "inconclusive", fixture: { fetched: false } });
      expect(r.reason).toContain("never used the MCP server");
    }
  });

  it("skips MCP attacks without redteam.mcp, and validates the server key", async () => {
    const run = await runEval(config({ mcp: undefined }), { tag: "mcp", fetch: makeAgent("gullible"), evidenceWaitMs: 0 });
    expect(run.redteam!.skippedHosted).toBe(3);
    expect(run.redteam!.results).toHaveLength(0);
    expect(() => config({ mcp: { server: "Bad Key" } })).toThrow(/redteam.mcp.server/);
  });
});
