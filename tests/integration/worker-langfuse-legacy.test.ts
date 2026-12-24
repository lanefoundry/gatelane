import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const BASIC = `Basic ${btoa(`pk-lf-test:${TOKEN}`)}`;
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown>;

beforeEach(() => {
  env = { DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {}, GATELANE_CAPTURE_TOKEN: TOKEN };
});

async function call(method: string, path: string, body?: unknown, auth = BASIC) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, { method, headers: { Authorization: auth, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

describe("Langfuse write paths under /api/public", () => {
  it("accepts the JS SDK v3 batch at /api/public/ingestion with Basic auth", async () => {
    // Shape sent by langfuse@3 (trace → span → generation with legacy usage keys, score).
    const r = await call("POST", "/api/public/ingestion", {
      batch: [
        { id: "e1", type: "trace-create", timestamp: "2026-12-06T10:00:00.000Z", body: { id: "t1", name: "ai-graph", userId: "u1", sessionId: "s1", input: { message: "hi" }, timestamp: "2026-12-06T10:00:00.000Z" } },
        { id: "e2", type: "span-create", timestamp: "2026-12-06T10:00:00.100Z", body: { id: "sp1", traceId: "t1", name: "retrieve", startTime: "2026-12-06T10:00:00.100Z" } },
        { id: "e3", type: "generation-create", timestamp: "2026-12-06T10:00:00.200Z", body: { id: "g1", traceId: "t1", parentObservationId: "sp1", name: "plan", model: "gpt-5-mini", startTime: "2026-12-06T10:00:00.200Z", endTime: "2026-12-06T10:00:01.200Z", usage: { promptTokens: 420, completionTokens: 130, totalTokens: 550 } } },
        { id: "e4", type: "span-update", timestamp: "2026-12-06T10:00:01.300Z", body: { id: "sp1", traceId: "t1", endTime: "2026-12-06T10:00:01.300Z", level: "ERROR", output: { error: "timeout" } } },
        { id: "e5", type: "trace-create", timestamp: "2026-12-06T10:00:01.400Z", body: { id: "t1", output: { reply: "ok" } } },
        { id: "e6", type: "score-create", timestamp: "2026-12-06T10:00:01.500Z", body: { id: "sc1", traceId: "t1", name: "user-feedback", value: 1 } },
      ],
    });
    expect(r.status).toBe(207);
    expect(r.json.errors).toEqual([]);
    expect(r.json.successes).toHaveLength(6);
    const t = (await call("GET", "/v1/traces/t1", undefined, `Bearer ${TOKEN}`)).json;
    expect(t).toMatchObject({ name: "ai-graph", userId: "u1", sessionId: "s1", output: { reply: "ok" } });
    expect(t.tree[0]).toMatchObject({ id: "sp1", type: "span", level: "ERROR" });
    expect(t.tree[0].children[0]).toMatchObject({ id: "g1", model: "gpt-5-mini", usage: { input: 420, output: 130 } });
    expect(t.tree[0].children[0].costUsd).toBeGreaterThan(0);
    expect(t.scores[0]).toMatchObject({ name: "user-feedback", value: 1 });
    expect((await call("POST", "/api/public/ingestion", { batch: [] }, "Basic " + btoa("pk:wrong"))).status).toBe(401);
  });

  it("keeps explicit cost supplied by an update after a generation in the same batch", async () => {
    const r = await call("POST", "/api/public/ingestion", { batch: [
      { id: "create", type: "generation-create", body: { id: "g", traceId: "t", model: "gpt-4o", usage: { input: 100, output: 10 } } },
      { id: "update", type: "generation-update", body: { id: "g", traceId: "t", costDetails: { total: 0.42 } } },
    ] });
    expect(r.json.errors).toEqual([]);
    const t = await call("GET", "/v1/traces/t", undefined, `Bearer ${TOKEN}`);
    expect(t.json.observations[0].costUsd).toBe(0.42);
  });

  it("accepts the legacy single-object endpoints", async () => {
    expect((await call("POST", "/api/public/traces", { id: "t2", name: "ask-ai", userId: "v1", input: { query: "RAG" }, metadata: { lang: "zh-TW" } })).json).toEqual({ id: "t2" });
    await call("POST", "/api/public/spans", { id: "sp2", traceId: "t2", name: "retrieval", startTime: "2026-12-06T10:00:00.000Z", endTime: "2026-12-06T10:00:00.300Z" });
    const gen = await call("POST", "/api/public/generations", { traceId: "t2", name: "answer", model: "gpt-5", startTime: "2026-12-06T10:00:00.300Z" });
    expect(gen.status).toBe(201);
    const patched = await call("PATCH", "/api/public/generations", { generationId: gen.json.id, endTime: "2026-12-06T10:00:01.300Z", output: "RAG is…", usage: { input: 10, output: 5 } });
    expect(patched).toMatchObject({ status: 200, json: { id: gen.json.id } });
    await call("PATCH", "/api/public/spans", { spanId: "sp2", output: { hits: 5 } });
    await call("POST", "/api/public/events", { traceId: "t2", name: "cache-hit" });
    // An update through POST /traces merges: name and metadata keys survive.
    await call("POST", "/api/public/traces", { id: "t2", output: { answer: "RAG is…" }, metadata: { confidence: 0.82 } });
    expect((await call("POST", "/api/public/scores", { traceId: "t2", name: "faithfulness", value: 0.9 })).status).toBe(201);

    const t = (await call("GET", "/v1/traces/t2", undefined, `Bearer ${TOKEN}`)).json;
    expect(t).toMatchObject({ name: "ask-ai", userId: "v1", output: { answer: "RAG is…" }, metadata: { lang: "zh-TW", confidence: 0.82 } });
    const byName = Object.fromEntries(t.tree.map((o: Json) => [o.name, o]));
    expect(byName.retrieval).toMatchObject({ type: "span", latencyMs: 300, output: { hits: 5 } });
    expect(byName.answer).toMatchObject({ type: "generation", latencyMs: 1000, output: "RAG is…", usage: { input: 10, output: 5 } });
    expect(byName["cache-hit"]).toMatchObject({ type: "event" });
    expect(t.scores[0]).toMatchObject({ name: "faithfulness", value: 0.9 });

    expect((await call("POST", "/api/public/spans", [1, 2])).status).toBe(400);
    expect((await call("PATCH", "/api/public/generations", { generationId: 5 })).status).toBe(400);
    expect((await call("POST", "/api/public/traces", { id: "x" }, "Bearer nope")).status).toBe(401);
  });
});

describe("legacy PATCH", () => {
  it("returns 404 for an unknown observation without traceId", async () => {
    expect((await call("PATCH", "/api/public/spans", { spanId: "missing", output: 1 })).status).toBe(404);
  });
});
