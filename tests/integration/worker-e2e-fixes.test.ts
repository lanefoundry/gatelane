/**
 * Regressions for the bugs the 2026-12-07 end-to-end run found on the live
 * deployment (docs/reports/2026-12-07-e2e/summary.md).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const CAPTURE = "capture-token";
const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown>;

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: CAPTURE, GATELANE_ADMIN_TOKEN: ADMIN,
  };
});

async function call(method: string, path: string, auth: string | null, body?: unknown, headers: Record<string, string> = {}) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

const admin = `Bearer ${ADMIN}`;
const capture = `Bearer ${CAPTURE}`;
const basic = (pk: string, sk: string) => `Basic ${btoa(`${pk}:${sk}`)}`;

async function projectKey(name: string) {
  const p = await call("POST", "/v1/projects", admin, { name });
  const k = await call("POST", `/v1/projects/${p.json.id}/api-keys`, admin, {});
  return basic(k.json.publicKey, k.json.secretKey);
}

const ingest = (auth: string, ...events: Json[]) => call("POST", "/api/public/ingestion", auth, { batch: events });

describe("gate read routes need a token", () => {
  const routes = ["/v1/captures", "/v1/datasets", "/v1/datasets/x", "/v1/replay-runs", "/v1/replay-runs/x",
    "/v1/promotions", "/v1/promotions/x", "/v1/audit-log", "/v1/canaries", "/v1/canaries/x"];

  it("refuses anonymous requests and project keys, and serves the admin and capture tokens", async () => {
    const key = await projectKey("alpha");
    for (const r of routes) {
      expect((await call("GET", r, null)).status, `anonymous ${r}`).toBe(401);
      expect((await call("GET", r, key)).status, `project key ${r}`).toBe(403);
      expect((await call("GET", r, admin)).status, `admin ${r}`).not.toBe(401);
      expect((await call("GET", r, capture)).status, `capture ${r}`).not.toBe(401);
    }
  });
});

describe("concurrent ingestion merges instead of overwriting", () => {
  // Each statement waits a random few ms, so the two requests interleave.
  beforeEach(() => {
    env.DB = createD1(MIGRATIONS, { jitterMs: 3 });
  });

  it("keeps a trace's create and its later update when the batches arrive together", async () => {
    const key = await projectKey("alpha");
    for (let i = 0; i < 5; i++) {
      const id = `t${i}`;
      await Promise.all([
        ingest(key, { id: `${id}-c`, type: "trace-create", timestamp: "2026-12-07T10:00:00.000Z",
          body: { id, name: "ask", userId: "u1", input: { q: "hi" }, tags: ["a"], metadata: { stage: 1 }, environment: "preview" } }),
        ingest(key, { id: `${id}-u`, type: "trace-create", timestamp: "2026-12-07T10:00:01.000Z",
          body: { id, output: "answer", tags: ["b"], metadata: { latency_ms: 5 } } }),
      ]);
      const t = (await call("GET", `/v1/traces/${id}`, key)).json;
      expect(t).toMatchObject({ name: "ask", userId: "u1", input: { q: "hi" }, output: "answer", environment: "preview" });
      expect(t.metadata).toEqual({ stage: 1, latency_ms: 5 });
      expect([...t.tags].sort()).toEqual(["a", "b"]);
    }
  });

  it("keeps a generation's model, usage, cost and end time when its update lands first", async () => {
    const key = await projectKey("alpha");
    await ingest(key, { id: "c", type: "trace-create", timestamp: "2026-12-07T10:00:00.000Z", body: { id: "t", name: "ask" } });
    await Promise.all([
      ingest(key, { id: "g-u", type: "generation-update", timestamp: "2026-12-07T10:00:02.000Z",
        body: { id: "g", traceId: "t", endTime: "2026-12-07T10:00:02.000Z", output: "hello" } }),
      ingest(key, { id: "g-c", type: "generation-create", timestamp: "2026-12-07T10:00:00.100Z",
        body: { id: "g", traceId: "t", name: "llm", model: "gpt-4o", startTime: "2026-12-07T10:00:00.100Z", usage: { input: 1000, output: 500 } } }),
    ]);
    const o = (await call("GET", "/v1/traces/t", key)).json.observations[0];
    expect(o).toMatchObject({ name: "llm", type: "generation", model: "gpt-4o", output: "hello",
      startTime: "2026-12-07T10:00:00.100Z", endTime: "2026-12-07T10:00:02.000Z" });
    expect(o.costUsd).toBeGreaterThan(0);
  });

  it("re-prices a generation when a later update brings its usage", async () => {
    const key = await projectKey("alpha");
    await ingest(key, { id: "c", type: "generation-create", timestamp: "2026-12-07T10:00:00.000Z",
      body: { id: "g", traceId: "t", name: "llm", model: "gpt-4o", startTime: "2026-12-07T10:00:00.000Z", usage: { input: 10, output: 0 } } });
    const before = (await call("GET", "/v1/traces/t", key)).json.observations[0].costUsd;
    await ingest(key, { id: "u", type: "generation-update", timestamp: "2026-12-07T10:00:01.000Z",
      body: { id: "g", traceId: "t", usage: { input: 10000, output: 5000 } } });
    const after = (await call("GET", "/v1/traces/t", key)).json.observations[0].costUsd;
    expect(after).toBeGreaterThan(before);
  });

  it("still refuses to write another project's trace id", async () => {
    const a = await projectKey("alpha");
    const b = await projectKey("beta");
    await ingest(a, { id: "c", type: "trace-create", body: { id: "shared", name: "mine" } });
    const r = await ingest(b, { id: "c", type: "trace-create", body: { id: "shared", name: "theirs" } });
    expect(r.json.errors[0].status).toBe(409);
    expect((await call("GET", "/v1/traces/shared", a)).json.name).toBe("mine");
  });
});

describe("evaluator filters", () => {
  it("rejects malformed filters and reads old malformed rows safely", async () => {
    const key = await projectKey("alpha");
    const base = { name: "judge", prompt: "Rate {{output}}", scoreName: "judge" };
    expect((await call("POST", "/v1/evaluators", key, { ...base, filter: { tags: "ab" } })).status).toBe(400);
    expect((await call("POST", "/v1/evaluators", key, { ...base, filter: { name: 3 } })).status).toBe(400);
    expect((await call("POST", "/v1/evaluators", key, { ...base, filter: { bogus: "x" } })).status).toBe(400);
    const ok = await call("POST", "/v1/evaluators", key, { ...base, filter: { tags: ["ab"], environment: "production" } });
    expect(ok.status).toBe(201);

    // A row saved before validation existed comes back with a usable filter.
    const db = env.DB as { prepare: (s: string) => { bind: (...a: unknown[]) => { run: () => Promise<unknown> } } };
    await db.prepare("UPDATE evaluators SET filter = ? WHERE id = ?").bind(JSON.stringify({ tags: "ab", name: 7 }), ok.json.id).run();
    const listed = (await call("GET", "/v1/evaluators", key)).json.evaluators[0];
    expect(listed.filter).toEqual({ tags: ["ab"] });
  });
});

describe("protected prompt labels", () => {
  it("cannot be removed by deleting the version through another label or latest", async () => {
    const key = await projectKey("alpha");
    const project = { "X-Gatelane-Project": "alpha" };
    await call("POST", "/v1/prompt-protected-labels", admin, { label: "production" }, project);
    // Version 1 is production (set by the admin), and also carries "staging".
    expect((await call("POST", "/v1/prompts", admin, { name: "p", prompt: "v1", labels: ["production", "staging"] }, project)).status).toBe(200);

    expect((await call("DELETE", "/v1/prompts/p?label=staging", key)).status).toBe(403);
    expect((await call("DELETE", "/v1/prompts/p?label=latest", key)).status).toBe(403);
    expect((await call("DELETE", "/v1/prompts/p?version=1", key)).status).toBe(403);
    expect((await call("GET", "/api/public/v2/prompts/p", key)).json.prompt).toBe("v1");

    // An unprotected version can still be deleted by label.
    expect((await call("POST", "/v1/prompts", key, { name: "p", prompt: "v2", labels: ["dev"] })).status).toBe(200);
    expect((await call("DELETE", "/v1/prompts/p?label=dev", key)).status).toBe(204);
    // The admin token may delete a protected version.
    expect((await call("DELETE", "/v1/prompts/p?label=staging", admin, undefined, project)).status).toBe(204);
  });
});

describe("timestamps with a UTC offset", () => {
  it("are stored as UTC so time filters find them", async () => {
    const key = await projectKey("alpha");
    await ingest(key, { id: "c", type: "trace-create", body: { id: "t", name: "ask", timestamp: "2026-12-01T10:00:00+08:00" } });
    const t = (await call("GET", "/v1/traces/t", key)).json;
    expect(t.timestamp).toBe("2026-12-01T02:00:00.000Z");
    const found = await call("GET", "/v1/traces?since=2026-12-01T09:00:00%2B08:00&until=2026-12-01T03:00:00Z", key);
    expect(found.json.traces.map((x: Json) => x.id)).toEqual(["t"]);
    // An unparsable timestamp is refused instead of being stored as text.
    const bad = await ingest(key, { id: "b", type: "trace-create", body: { id: "u", timestamp: "yesterday-ish" } });
    expect(bad.json.errors[0].status).toBe(400);
  });
});

describe("metrics queries", () => {
  const q = (query: Json) => `/api/public/v2/metrics?query=${encodeURIComponent(JSON.stringify(query))}`;
  const count = { view: "observations", metrics: [{ measure: "count", aggregation: "count" }] };

  it("refuse a range with too many time buckets instead of exhausting the Worker", async () => {
    const key = await projectKey("alpha");
    const huge = await call("GET", q({ ...count, fromTimestamp: "2020-01-01T00:00:00Z", toTimestamp: "2030-01-01T00:00:00Z", timeDimension: { granularity: "minute" } }), key);
    expect(huge.status).toBe(400);
    expect(huge.json.error).toMatch(/too large/);
    const ok = await call("GET", q({ ...count, fromTimestamp: "2020-01-01T00:00:00Z", toTimestamp: "2030-01-01T00:00:00Z", timeDimension: { granularity: "month" } }), key);
    expect(ok.status).toBe(200);
  });

  it("validate filter operators up front, for queries, dashboards and alerts", async () => {
    const key = await projectKey("alpha");
    const range = { fromTimestamp: "2026-12-01T00:00:00Z", toTimestamp: "2026-12-02T00:00:00Z" };
    const regex = [{ column: "name", operator: "regex", type: "string", value: "x" }];
    // No rows in the window: the bad operator used to pass.
    expect((await call("GET", q({ ...count, ...range, filters: regex }), key)).status).toBe(400);
    expect((await call("GET", q({ ...count, ...range, filters: [{ column: "latency", operator: ">", type: "number", value: "fast" }] }), key)).status).toBe(400);
    const widget = { title: "w", chartType: "line", query: { ...count, filters: regex } };
    expect((await call("POST", "/v1/dashboards", key, { name: "d", widgets: [widget] })).status).toBe(400);
    env.GATELANE_ENCRYPTION_KEY = "d".repeat(64);
    const rule = { name: "r", windowMinutes: 10, operator: ">=", threshold: 1, channel: "slack", url: "https://hooks.slack.com/services/T/B/x", query: { ...count, filters: regex } };
    expect((await call("POST", "/v1/alerts", key, rule)).status).toBe(400);
  });
});

describe("annotation queue batch add", () => {
  it("adds nothing when any item is invalid", async () => {
    const key = await projectKey("alpha");
    await ingest(key, { id: "c", type: "trace-create", body: { id: "t1", name: "ask" } });
    const cfg = await call("POST", "/v1/score-configs", key, { name: "quality", dataType: "NUMERIC", minValue: 0, maxValue: 1 });
    const queue = await call("POST", "/v1/annotation-queues", key, { name: "review", scoreConfigIds: [cfg.json.id] });
    expect(queue.status).toBe(201);
    const bad = await call("POST", `/v1/annotation-queues/${queue.json.id}/items`, key, {
      items: [{ objectType: "TRACE", objectId: "t1" }, { objectType: "TRACE", objectId: "missing" }],
    });
    expect(bad.status).toBe(404);
    expect(bad.json.error).toMatch(/trace "missing"/);
    const after = await call("GET", `/v1/annotation-queues/${queue.json.id}/items`, key);
    expect(after.json, JSON.stringify(after)).toMatchObject({ items: [] });
    const good = await call("POST", `/v1/annotation-queues/${queue.json.id}/items`, key, { items: [{ objectType: "TRACE", objectId: "t1" }] });
    expect(good.json.added).toBe(1);
  });
});

describe("scores with a config", () => {
  it("take their dataType from the config when it is omitted (as in Langfuse)", async () => {
    const key = await projectKey("alpha");
    await ingest(key, { id: "c", type: "trace-create", body: { id: "t", name: "ask" } });
    const bool = await call("POST", "/v1/score-configs", key, { name: "correct", dataType: "BOOLEAN" });
    const cat = await call("POST", "/v1/score-configs", key, { name: "tone", dataType: "CATEGORICAL", categories: ["warm", "cold"] });
    expect((await call("POST", "/v1/scores", key, { traceId: "t", name: "correct", value: 1, configId: bool.json.id })).status).toBe(201);
    expect((await call("POST", "/v1/scores", key, { traceId: "t", name: "correct", value: 0.5, configId: bool.json.id })).status).toBe(400);
    expect((await call("POST", "/v1/scores", key, { traceId: "t", name: "tone", value: "warm", configId: cat.json.id })).status).toBe(201);
    const scores = (await call("GET", "/v1/scores", key)).json.scores;
    expect(scores.find((s: Json) => s.name === "correct")).toMatchObject({ dataType: "BOOLEAN", value: 1 });
  });
});

describe("evaluators without a judge", () => {
  it("say no judge is configured instead of failing every job against a mock", async () => {
    const key = await projectKey("alpha");
    const ev = await call("POST", "/v1/evaluators", key, { name: "judge", prompt: "Rate {{output}}", scoreName: "q" });
    const run = await call("POST", `/v1/evaluators/${ev.json.id}/run`, key, {});
    expect(run.status).toBe(400);
    expect(run.json.error).toMatch(/no judge configured/);
  });
});
