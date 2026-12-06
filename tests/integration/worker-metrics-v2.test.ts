import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(async () => {
  env = { DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {}, GATELANE_CAPTURE_TOKEN: TOKEN };
  await seed();
});

async function call(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { Authorization: auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}

const gen = (id: string, traceId: string, model: string, start: string, endMs: number, tin: number, tout: number, cost: number, extra: Json = {}) => ({
  id: `e-${id}`, type: "generation-create", body: {
    id, traceId, name: "llm", model, startTime: start,
    completionStartTime: new Date(Date.parse(start) + 100).toISOString(),
    endTime: new Date(Date.parse(start) + endMs).toISOString(),
    usage: { input: tin, output: tout }, costDetails: { input: cost / 2, output: cost / 2, total: cost }, ...extra,
  },
});

async function seed() {
  const r = await call("POST", "/v1/ingestion", {
    batch: [
      { id: "t1", type: "trace-create", body: { id: "t1", name: "chat", userId: "u1", tags: ["prod", "web"], release: "r1", timestamp: "2026-12-01T10:00:00.000Z" } },
      { id: "t2", type: "trace-create", body: { id: "t2", name: "search", userId: "u2", tags: ["prod"], timestamp: "2026-12-02T10:00:00.000Z" } },
      gen("g1", "t1", "gpt-5", "2026-12-01T10:00:00.000Z", 1000, 100, 50, 0.01, { metadata: { team: "a" } }),
      gen("g2", "t1", "gpt-5", "2026-12-01T11:00:00.000Z", 3000, 300, 150, 0.03, { metadata: { team: "b" } }),
      gen("g3", "t2", "claude-sonnet-5", "2026-12-02T10:00:00.000Z", 2000, 200, 100, 0.02, { level: "ERROR" }),
      { id: "s1", type: "span-create", body: { id: "sp1", traceId: "t2", parentObservationId: "g3", name: "tool", startTime: "2026-12-02T10:00:01.000Z" } },
      { id: "sc1", type: "score-create", body: { traceId: "t1", observationId: "g1", name: "quality", value: 0.8, timestamp: "2026-12-01T12:00:00.000Z" } },
      { id: "sc2", type: "score-create", body: { traceId: "t2", name: "quality", value: 0.4, timestamp: "2026-12-02T12:00:00.000Z" } },
      { id: "sc3", type: "score-create", body: { traceId: "t1", name: "ok", value: 1, dataType: "BOOLEAN", timestamp: "2026-12-01T12:00:00.000Z" } },
      { id: "sc4", type: "score-create", body: { traceId: "t2", name: "ok", value: 0, dataType: "BOOLEAN", timestamp: "2026-12-02T12:00:00.000Z" } },
      { id: "sc5", type: "score-create", body: { traceId: "t2", name: "tone", value: "rude", dataType: "CATEGORICAL", timestamp: "2026-12-02T12:00:00.000Z" } },
    ],
  });
  expect(r.json.errors).toEqual([]);
}

const RANGE = { fromTimestamp: "2026-12-01T00:00:00.000Z", toTimestamp: "2026-12-03T00:00:00.000Z" };
const q = (query: Json) => call("GET", `/api/public/v2/metrics?query=${encodeURIComponent(JSON.stringify({ ...RANGE, ...query }))}`);

describe("Metrics API v2", () => {
  it("groups observations by model with sums, averages and percentiles", async () => {
    const r = await q({
      view: "observations",
      dimensions: [{ field: "providedModelName" }],
      metrics: [
        { measure: "count", aggregation: "count" }, { measure: "totalCost", aggregation: "sum" },
        { measure: "latency", aggregation: "avg" }, { measure: "latency", aggregation: "p50" },
        { measure: "inputTokens", aggregation: "sum" }, { measure: "timeToFirstToken", aggregation: "max" },
      ],
      filters: [{ column: "type", operator: "any of", value: ["GENERATION"], type: "stringOptions" }],
    });
    expect(r.status).toBe(200);
    expect(r.json.data).toHaveLength(2);
    const gpt = r.json.data[0];
    expect(gpt).toMatchObject({ providedModelName: "gpt-5", count_count: 2, avg_latency: 2000, p50_latency: 2000, sum_inputTokens: 400, max_timeToFirstToken: 100 });
    expect(gpt.sum_totalCost).toBeCloseTo(0.04);
    expect(r.json.data[1]).toMatchObject({ providedModelName: "claude-sonnet-5", count_count: 1 });
  });

  it("buckets by time, fills empty buckets and orders ascending", async () => {
    const r = await q({ view: "observations", metrics: [{ measure: "count", aggregation: "count" }], timeDimension: { granularity: "day" } });
    expect(r.json.data).toEqual([
      { time_dimension: "2026-12-01T00:00:00.000Z", count_count: 2 },
      { time_dimension: "2026-12-02T00:00:00.000Z", count_count: 2 },
    ]);
    const hours = await q({ view: "observations", metrics: [{ measure: "count", aggregation: "count" }], timeDimension: { granularity: "hour" }, config: { row_limit: 1000 } });
    expect(hours.json.data).toHaveLength(48);
    const auto = await q({ view: "observations", metrics: [{ measure: "count", aggregation: "count" }], timeDimension: { granularity: "auto" } });
    expect(auto.json.data).toHaveLength(48); // 2 days / ~50 buckets → hour
  });

  it("filters on tags, trace dimensions, metadata, levels and root status", async () => {
    const count = async (filters: Json[]) =>
      (await q({ view: "observations", metrics: [{ measure: "count", aggregation: "count" }], filters })).json.data[0]?.count_count ?? 0;
    expect(await count([{ column: "tags", operator: "any of", value: ["web"], type: "arrayOptions" }])).toBe(2);
    expect(await count([{ column: "tags", operator: "none of", value: ["web"], type: "arrayOptions" }])).toBe(2);
    expect(await count([{ column: "traceName", operator: "=", value: "search", type: "string" }])).toBe(2);
    expect(await count([{ column: "userId", operator: "=", value: "u1", type: "string" }])).toBe(2);
    expect(await count([{ column: "metadata", key: "team", operator: "=", value: "b", type: "stringObject" }])).toBe(1);
    expect(await count([{ column: "level", operator: "=", value: "ERROR", type: "string" }])).toBe(1);
    expect(await count([{ column: "isRootObservation", operator: "=", value: false, type: "boolean" }])).toBe(1);
    expect(await count([{ column: "startTime", operator: ">=", value: "2026-12-01T10:30:00Z", type: "datetime" }])).toBe(3);
    expect(await count([{ column: "release", operator: "is null", type: "null" }])).toBe(2);
  });

  it("aggregates score views", async () => {
    const num = await q({ view: "scores-numeric", dimensions: [{ field: "name" }], metrics: [{ measure: "value", aggregation: "avg" }, { measure: "count", aggregation: "count" }] });
    const quality = num.json.data.find((d: Json) => d.name === "quality");
    expect(quality.avg_value).toBeCloseTo(0.6);
    expect(quality.count_count).toBe(2);
    const bool = await q({ view: "scores-boolean", dimensions: [{ field: "traceName" }], metrics: [{ measure: "value", aggregation: "avg" }], orderBy: [{ field: "traceName", direction: "asc" }] });
    expect(bool.json.data).toEqual([{ traceName: "chat", avg_value: 1 }, { traceName: "search", avg_value: 0 }]);
    const cat = await q({ view: "scores-categorical", dimensions: [{ field: "stringValue" }], metrics: [{ measure: "count", aggregation: "count" }] });
    expect(cat.json.data).toEqual([{ stringValue: "rude", count_count: 1 }]);
    const obsName = await q({ view: "scores-numeric", dimensions: [{ field: "observationName" }], metrics: [{ measure: "count", aggregation: "count" }], filters: [{ column: "observationId", operator: "is not null", type: "null" }] });
    expect(obsName.json.data).toEqual([{ observationName: "llm", count_count: 1 }]);
  });

  it("returns histograms and respects row_limit and orderBy", async () => {
    const h = await q({ view: "observations", metrics: [{ measure: "latency", aggregation: "histogram" }], filters: [{ column: "type", operator: "=", value: "GENERATION", type: "string" }], config: { bins: 2 } });
    expect(h.json.data[0].histogram_latency).toEqual([[1000, 2000, 1], [2000, 3000, 2]]);
    const lim = await q({ view: "observations", dimensions: [{ field: "name" }], metrics: [{ measure: "count", aggregation: "count" }], orderBy: [{ field: "name", direction: "desc" }], config: { row_limit: 1 } });
    expect(lim.json.data).toEqual([{ name: "tool", count_count: 1 }]);
  });

  it("validates queries like Langfuse", async () => {
    expect((await q({ view: "traces", metrics: [{ measure: "count", aggregation: "count" }] })).status).toBe(400);
    const hc = await q({ view: "observations", dimensions: [{ field: "traceId" }], metrics: [{ measure: "count", aggregation: "count" }] });
    expect(hc.status).toBe(400);
    expect(hc.json.error).toMatch(/high cardinality/);
    expect((await q({ view: "observations", metrics: [{ measure: "nope", aggregation: "sum" }] })).status).toBe(400);
    expect((await q({ view: "observations", metrics: [] })).status).toBe(400);
    expect((await call("GET", "/api/public/v2/metrics?query=not-json")).status).toBe(400);
    expect((await call("GET", "/api/public/v2/metrics?query=%7B%7D", undefined, "Bearer wrong")).status).toBe(401);
    const post = await call("POST", "/v1/metrics/query", { ...RANGE, view: "observations", metrics: [{ measure: "count", aggregation: "count" }] });
    expect(post.json.data).toEqual([{ count_count: 4 }]);
  });
});

describe("dashboards", () => {
  it("creates, updates, lists and deletes dashboards with validated widgets", async () => {
    const widget = { title: "Cost per day", chartType: "line", query: { view: "observations", metrics: [{ measure: "totalCost", aggregation: "sum" }], timeDimension: { granularity: "day" } } };
    const created = await call("POST", "/v1/dashboards", { name: "Costs", widgets: [widget] });
    expect(created.status).toBe(201);
    expect(created.json.widgets[0]).toMatchObject({ title: "Cost per day", chartType: "line", query: { view: "observations" } });
    expect(created.json.widgets[0].id).toBeTruthy();
    expect(created.json.widgets[0].query.fromTimestamp).toBeUndefined();

    const bad = await call("POST", "/v1/dashboards", { name: "x", widgets: [{ ...widget, query: { ...widget.query, timeDimension: null } }] });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/line chart needs a timeDimension/);
    expect((await call("POST", "/v1/dashboards", { name: "x", widgets: [{ ...widget, query: { view: "observations", metrics: [{ measure: "x", aggregation: "sum" }] } }] })).status).toBe(400);

    const id = created.json.id;
    const upd = await call("PUT", `/v1/dashboards/${id}`, { name: "Costs v2", widgets: [...created.json.widgets, { ...widget, title: "Total", chartType: "number", query: { ...widget.query, timeDimension: null } }] });
    expect(upd.json).toMatchObject({ name: "Costs v2" });
    expect(upd.json.widgets.map((w: Json) => w.title)).toEqual(["Cost per day", "Total"]);
    expect(upd.json.widgets[0].id).toBe(created.json.widgets[0].id);
    expect((await call("GET", "/v1/dashboards")).json.dashboards).toHaveLength(1);
    expect((await call("DELETE", `/v1/dashboards/${id}`)).status).toBe(204);
    expect((await call("GET", `/v1/dashboards/${id}`)).status).toBe(404);
  });
});

describe("full-text search and users", () => {
  it("searches ids and names, and content with searchType=content", async () => {
    await call("POST", "/v1/ingestion", {
      batch: [
        { id: "t3", type: "trace-create", body: { id: "t3", name: "support", userId: "u1", input: { q: "Where is my Refund?" }, timestamp: "2026-12-02T11:00:00.000Z" } },
        { id: "o3", type: "span-create", body: { id: "o3", traceId: "t3", name: "lookup", output: "order 100%_done", startTime: "2026-12-02T11:00:00.000Z" } },
      ],
    });
    const ids = async (qs: string) => (await call("GET", `/v1/traces?${qs}`)).json.traces.map((t: Json) => t.id).sort();
    expect(await ids("search=SEAR")).toEqual(["t2"]);
    expect(await ids("search=u1")).toEqual(["t1", "t3"]);
    expect(await ids("search=refund")).toEqual([]);
    expect(await ids("search=refund&searchType=id&searchType=content")).toEqual(["t3"]);
    expect(await ids("search=100%25_&searchType=content")).toEqual(["t3"]);
    expect(await ids("search=1000%25&searchType=content")).toEqual([]);
  });

  it("lists users with rollups and returns one user", async () => {
    const users = (await call("GET", "/v1/users")).json.users;
    expect(users.map((u: Json) => u.id)).toEqual(["u2", "u1"]);
    const u1 = users[1];
    expect(u1).toMatchObject({ traceCount: 1, observationCount: 2, errorCount: 0, usage: { input: 400, output: 200 } });
    expect(u1.costUsd).toBeCloseTo(0.04);
    expect((await call("GET", "/v1/users?search=2")).json.users.map((u: Json) => u.id)).toEqual(["u2"]);
    expect((await call("GET", "/v1/users/u2")).json).toMatchObject({ id: "u2", traceCount: 1, errorCount: 1, observationCount: 2 });
    expect((await call("GET", "/v1/users/nobody")).status).toBe(404);
  });
});

describe("time series with dimensions", () => {
  it("fills every bucket for every group", async () => {
    const r = await q({ view: "observations", dimensions: [{ field: "providedModelName" }], metrics: [{ measure: "totalCost", aggregation: "sum" }, { measure: "latency", aggregation: "avg" }], timeDimension: { granularity: "day" } });
    const claude = r.json.data.filter((d: Json) => d.providedModelName === "claude-sonnet-5");
    expect(claude.map((d: Json) => d.time_dimension)).toEqual(["2026-12-01T00:00:00.000Z", "2026-12-02T00:00:00.000Z"]);
    expect(claude[0]).toMatchObject({ sum_totalCost: 0, avg_latency: null });
  });
});
