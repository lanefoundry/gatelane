/**
 * Regressions for the P2 tracing items of the 2026-12-07 end-to-end run
 * (docs/reports/2026-12-07-e2e/summary.md, items 13, 14, 15, 19 and 22).
 */
import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown>;

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: "capture-token", GATELANE_ADMIN_TOKEN: ADMIN,
  };
});

/** `body` is sent verbatim when it is a string, else as JSON. */
async function call(method: string, path: string, auth: string | null, body?: unknown) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

const admin = `Bearer ${ADMIN}`;
const basic = (pk: string, sk: string) => `Basic ${btoa(`${pk}:${sk}`)}`;

async function projectKey(name: string) {
  const p = await call("POST", "/v1/projects", admin, { name });
  const k = await call("POST", `/v1/projects/${p.json.id}/api-keys`, admin, {});
  return basic(k.json.publicKey, k.json.secretKey);
}

const ingest = (auth: string, ...events: Json[]) => call("POST", "/api/public/ingestion", auth, { batch: events });

describe("P2-13: null bodies and null batch items", () => {
  it("answers 400 for a null body and reports bad items one by one while the rest are stored", async () => {
    const key = await projectKey("alpha");
    for (const path of ["/api/public/ingestion", "/v1/ingestion", "/api/public/otel/v1/traces", "/v1/otel/v1/traces"]) {
      expect((await call("POST", path, key, "null")).status, path).toBe(400);
    }
    expect((await call("POST", "/v1/otel/v1/traces", key, { resourceSpans: "x" })).status).toBe(400);
    expect((await call("POST", "/v1/scores", key, "null")).status).toBe(400);

    const res = await ingest(key, null, 7, { id: "ok", type: "trace-create", body: { id: "t1", name: "ask" } });
    expect(res.status).toBe(207);
    expect(res.json.successes).toEqual([{ id: "ok", status: 201 }]);
    expect(res.json.errors).toHaveLength(2);
    expect(res.json.errors.map((e: Json) => e.status)).toEqual([400, 400]);
    expect((await call("GET", "/v1/traces/t1", key)).json.name).toBe("ask");

    // A null span inside resourceSpans is skipped, not a 500.
    const otlp = await call("POST", "/v1/otel/v1/traces", key, { resourceSpans: [null, { scopeSpans: [null, { spans: [null] }] }] });
    expect(otlp.status).toBe(200);
  });
});

describe("P2-14: observation level and score source are validated", () => {
  it("rejects unknown values per item in a batch and on single-object endpoints", async () => {
    const key = await projectKey("alpha");
    const res = await ingest(
      key,
      { id: "lvl", type: "span-create", body: { id: "o1", traceId: "t1", level: "BANANA" } },
      { id: "lvl-ok", type: "span-create", body: { id: "o2", traceId: "t1", level: "warning" } },
      { id: "src", type: "score-create", body: { traceId: "t1", name: "q", value: 1, source: "HACKER" } },
      { id: "src-ok", type: "score-create", body: { traceId: "t1", name: "q", value: 1, source: "eval" } },
    );
    expect(res.json.errors.map((e: Json) => [e.id, e.status])).toEqual([["lvl", 400], ["src", 400]]);
    expect(res.json.errors[0].message).toMatch(/level must be one of/);
    expect(res.json.errors[1].message).toMatch(/source must be one of/);
    const trace = (await call("GET", "/v1/traces/t1", key)).json;
    expect(trace.observations.map((o: Json) => [o.id, o.level])).toEqual([["o2", "WARNING"]]);
    expect(trace.scores.map((s: Json) => s.source)).toEqual(["EVAL"]);

    expect((await call("POST", "/api/public/spans", key, { id: "o3", traceId: "t1", level: "LOUD" })).status).toBe(400);
    expect((await call("POST", "/v1/scores", key, { traceId: "t1", name: "q", value: 1, source: "HACKER" })).status).toBe(400);
    expect((await call("POST", "/api/public/scores", key, { traceId: "t1", name: "q", value: 1, source: "HACKER" })).status).toBe(400);

    // OTLP: an unknown level attribute falls back to the status-derived level.
    const span = (id: string, level: string, code = 0) => ({
      traceId: "a".repeat(32), spanId: id, name: "s", startTimeUnixNano: "1765000000000000000",
      attributes: [{ key: "langfuse.observation.level", value: { stringValue: level } }], status: { code },
    });
    await call("POST", "/v1/otel/v1/traces", key, { resourceSpans: [{ scopeSpans: [{ spans: [span("1".repeat(16), "BANANA", 2), span("2".repeat(16), "debug")] }] }] });
    const otel = (await call("GET", `/v1/traces/${"a".repeat(32)}`, key)).json.observations;
    expect(Object.fromEntries(otel.map((o: Json) => [o.id, o.level]))).toEqual({ ["1".repeat(16)]: "ERROR", ["2".repeat(16)]: "DEBUG" });
  });
});

describe("P2-15: GET /v1/scores paginates with limit and offset", () => {
  it("pages through scores newest first without repeats", async () => {
    const key = await projectKey("alpha");
    for (let i = 0; i < 5; i++) {
      await call("POST", "/v1/scores", key, { id: `s${i}`, traceId: "t1", name: "q", value: i, timestamp: `2026-12-0${i + 1}T00:00:00.000Z` });
    }
    const page = async (offset: number) => (await call("GET", `/v1/scores?limit=2&offset=${offset}`, key)).json.scores.map((s: Json) => s.id);
    expect([await page(0), await page(2), await page(4)]).toEqual([["s4", "s3"], ["s2", "s1"], ["s0"]]);
    // Bad offsets fall back to 0, as on /v1/traces.
    expect(await page(-3)).toEqual(["s4", "s3"]);
  });
});

describe("P2-19: scores are checked against their score config", () => {
  it("refuses a score whose name differs from the config name and keeps the other config checks", async () => {
    const key = await projectKey("alpha");
    await ingest(key, { id: "c", type: "trace-create", body: { id: "t", name: "ask" } });
    const num = (await call("POST", "/v1/score-configs", key, { name: "quality", dataType: "NUMERIC", minValue: 0, maxValue: 1 })).json.id;
    const cat = (await call("POST", "/v1/score-configs", key, { name: "tone", dataType: "CATEGORICAL", categories: ["warm", "cold"] })).json.id;
    const bool = (await call("POST", "/v1/score-configs", key, { name: "correct", dataType: "BOOLEAN" })).json.id;

    const mismatch = await call("POST", "/api/public/scores", key, { traceId: "t", name: "some-other-name", value: 0.5, configId: num });
    expect(mismatch.status).toBe(400);
    expect(mismatch.json.error).toMatch(/does not match score config name "quality"/);
    const batch = await ingest(key, { id: "e", type: "score-create", body: { traceId: "t", name: "other", value: 0.5, configId: num } });
    expect(batch.json.errors).toMatchObject([{ id: "e", status: 400 }]);

    const post = (body: Json) => call("POST", "/v1/scores", key, { traceId: "t", ...body });
    expect((await post({ name: "quality", value: 0.5, configId: num })).status).toBe(201);
    expect((await post({ name: "quality", value: 1.5, configId: num })).status).toBe(400);
    expect((await post({ name: "quality", value: -0.1, configId: num })).status).toBe(400);
    expect((await post({ name: "quality", value: "warm", configId: num })).status).toBe(400);
    expect((await post({ name: "tone", value: "warm", configId: cat })).status).toBe(201);
    expect((await post({ name: "tone", value: "hot", configId: cat })).status).toBe(400);
    expect((await post({ name: "correct", value: 1, configId: bool })).status).toBe(201);
    expect((await post({ name: "correct", value: 2, configId: bool })).status).toBe(400);
    expect((await call("GET", "/v1/scores", key)).json.scores.map((s: Json) => s.name).sort()).toEqual(["correct", "quality", "tone"]);
  });
});

describe("P2-22: delete a trace or a score", () => {
  async function seed(key: string) {
    await ingest(
      key,
      { id: "a", type: "trace-create", body: { id: "t1", name: "ask" } },
      { id: "b", type: "span-create", body: { id: "o1", traceId: "t1" } },
      { id: "c", type: "score-create", body: { id: "s1", traceId: "t1", name: "q", value: 1 } },
      { id: "d", type: "score-create", body: { id: "s2", traceId: "t1", name: "q", value: 0 } },
      { id: "e", type: "trace-create", body: { id: "t2", name: "keep" } },
    );
  }

  it("removes the trace with its observations and scores, scoped to the key's project", async () => {
    const alpha = await projectKey("alpha");
    const beta = await projectKey("beta");
    await seed(alpha);

    // Another project's key sees 404 and nothing is removed.
    expect((await call("DELETE", "/v1/traces/t1", beta)).status).toBe(404);
    expect((await call("DELETE", "/v1/scores/s1", beta)).status).toBe(404);
    expect((await call("DELETE", "/api/public/traces/t1", beta)).status).toBe(404);
    expect((await call("GET", "/v1/traces/t1", alpha)).json.scores).toHaveLength(2);

    expect((await call("DELETE", "/v1/scores/s2", alpha)).status).toBe(204);
    expect((await call("DELETE", "/v1/scores/s2", alpha)).status).toBe(404);
    expect((await call("GET", "/v1/scores", alpha)).json.scores.map((s: Json) => s.id)).toEqual(["s1"]);

    expect((await call("DELETE", "/v1/traces/t1", alpha)).status).toBe(204);
    expect((await call("GET", "/v1/traces/t1", alpha)).status).toBe(404);
    expect((await call("GET", "/v1/scores", alpha)).json.scores).toEqual([]);
    const db = env.DB as { prepare: (q: string) => { first: () => Promise<Json> } };
    expect(await db.prepare("SELECT COUNT(*) AS n FROM observations WHERE trace_id = 't1'").first()).toEqual({ n: 0 });
    expect((await call("GET", "/v1/traces/t2", alpha)).status).toBe(200);
    expect((await call("DELETE", "/v1/traces/t1", alpha)).status).toBe(404);
    expect((await call("DELETE", "/v1/traces/t1", null)).status).toBe(401);
  });

  it("serves Langfuse's /api/public delete paths", async () => {
    const key = await projectKey("alpha");
    await seed(key);
    expect((await call("DELETE", "/api/public/scores/s1", key)).status).toBe(204);
    const del = await call("DELETE", "/api/public/traces/t1", key);
    expect(del.status).toBe(200);
    expect(del.json.message).toMatch(/deleted/);
    expect((await call("GET", "/v1/scores", key)).json.scores).toEqual([]);
    expect((await call("GET", "/v1/traces/t1", key)).status).toBe(404);
  });
});
