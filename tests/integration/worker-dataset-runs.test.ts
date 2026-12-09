/**
 * Langfuse-compatible dataset endpoints and dataset runs (experiments):
 * /api/public/v2/datasets, /api/public/dataset-items, /api/public/dataset-run-items,
 * /api/public/datasets/:name/runs[/:run], and the native run comparison under
 * /v1/eval-datasets/:name/runs.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { LangfuseClient } from "@langfuse/client";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";
import { seedRunsFixture, type ExpectedRunStats } from "../helpers/dataset-runs-fixture.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const ADMIN = "admin-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS), CAPTURES: { put: async () => undefined }, GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: "capture-token", GATELANE_ADMIN_TOKEN: ADMIN, GATELANE_ENCRYPTION_KEY: "e".repeat(64),
  };
});
afterEach(() => vi.restoreAllMocks());

async function call(method: string, path: string, auth: string | null, body?: unknown) {
  const res = await worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { ...(auth ? { Authorization: auth } : {}), "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
  const text = await res.text();
  let json: Json = text;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status, json };
}

const admin = `Bearer ${ADMIN}`;

async function project(name: string) {
  const p = await call("POST", "/v1/projects", admin, { name });
  const k = await call("POST", `/v1/projects/${p.json.id}/api-keys`, admin, {});
  const { publicKey, secretKey } = k.json as { publicKey: string; secretKey: string };
  return { id: p.json.id as string, publicKey, secretKey, key: `Basic ${btoa(`${publicKey}:${secretKey}`)}` };
}

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();

/** One trace with one generation lasting `latencyMs` and costing `cost`, plus numeric scores. */
async function seedTrace(key: string, id: string, o: { output: unknown; latencyMs: number; cost: number; scores?: Record<string, number> }) {
  const batch: Json[] = [
    { id: `${id}-t`, type: "trace-create", timestamp: iso(0), body: { id, name: "qa", input: "q", output: o.output, timestamp: iso(0) } },
    { id: `${id}-g`, type: "generation-create", timestamp: iso(0), body: {
      id: `${id}-gen`, traceId: id, name: "llm", startTime: iso(0), endTime: iso(o.latencyMs), costDetails: { total: o.cost },
    } },
    ...Object.entries(o.scores ?? {}).map(([name, value]) => ({
      id: `${id}-s-${name}`, type: "score-create", timestamp: iso(0), body: { id: `${id}-score-${name}`, traceId: id, name, value },
    })),
  ];
  const r = await call("POST", "/api/public/ingestion", key, { batch });
  expect(r.status).toBe(207);
  expect(r.json.errors).toEqual([]);
}

async function seedDataset(key: string, name: string, items: Array<{ id: string; input: unknown; expectedOutput?: unknown }>) {
  expect((await call("POST", "/api/public/v2/datasets", key, { name })).status).toBe(200);
  for (const it of items) {
    expect((await call("POST", "/api/public/dataset-items", key, { datasetName: name, ...it })).status).toBe(200);
  }
}

describe("Langfuse dataset endpoints", () => {
  it("create / upsert / list / get datasets with Langfuse shapes", async () => {
    const a = await project("alpha");
    const created = await call("POST", "/api/public/v2/datasets", a.key, { name: "qa", description: "questions", metadata: { v: 1 } });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({
      name: "qa", description: "questions", metadata: { v: 1 }, projectId: a.id, inputSchema: null, expectedOutputSchema: null,
    });
    expect(typeof created.json.id).toBe("string");
    expect(typeof created.json.createdAt).toBe("string");

    // Same name upserts the same dataset.
    const again = await call("POST", "/api/public/v2/datasets", a.key, { name: "qa", description: "updated" });
    expect(again.json).toMatchObject({ id: created.json.id, description: "updated", metadata: { v: 1 } });
    await call("POST", "/api/public/v2/datasets", a.key, { name: "other" });

    const list = await call("GET", "/api/public/v2/datasets?limit=1&page=2", a.key);
    expect(list.status).toBe(200);
    expect(list.json.meta).toEqual({ page: 2, limit: 1, totalItems: 2, totalPages: 2 });
    expect(list.json.data).toHaveLength(1);

    expect((await call("GET", "/api/public/v2/datasets/qa", a.key)).json).toMatchObject({ id: created.json.id, name: "qa" });
    expect((await call("GET", "/api/public/v2/datasets/missing", a.key)).status).toBe(404);
    expect((await call("POST", "/api/public/v2/datasets", a.key, {})).status).toBe(400);

    // Another project sees neither.
    const b = await project("beta");
    expect((await call("GET", "/api/public/v2/datasets/qa", b.key)).status).toBe(404);
    expect((await call("GET", "/api/public/v2/datasets", b.key)).json.meta.totalItems).toBe(0);
  });

  it("dataset items: upsert by id, list by datasetName with pagination, get, delete, project scope", async () => {
    const a = await project("alpha");
    await call("POST", "/api/public/v2/datasets", a.key, { name: "qa" });
    const created = await call("POST", "/api/public/dataset-items", a.key, {
      datasetName: "qa", id: "item-1", input: { q: "2+2?" }, expectedOutput: "4", metadata: { topic: "math" },
    });
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({
      id: "item-1", datasetName: "qa", input: { q: "2+2?" }, expectedOutput: "4", metadata: { topic: "math" },
      sourceTraceId: null, sourceObservationId: null, status: "ACTIVE",
    });
    expect(typeof created.json.datasetId).toBe("string");

    const updated = await call("POST", "/api/public/dataset-items", a.key, { datasetName: "qa", id: "item-1", input: { q: "3+3?" }, expectedOutput: "6" });
    expect(updated.json).toMatchObject({ id: "item-1", input: { q: "3+3?" }, expectedOutput: "6", createdAt: created.json.createdAt });
    await call("POST", "/api/public/dataset-items", a.key, { datasetName: "qa", id: "item-2", input: "hi" });
    await call("POST", "/api/public/dataset-items", a.key, { datasetName: "qa", id: "item-3", input: "yo" });

    const page2 = await call("GET", "/api/public/dataset-items?datasetName=qa&limit=2&page=2", a.key);
    expect(page2.json.meta).toEqual({ page: 2, limit: 2, totalItems: 3, totalPages: 2 });
    expect(page2.json.data.map((i: Json) => i.id)).toEqual(["item-3"]);
    expect((await call("GET", "/api/public/dataset-items?datasetName=nope", a.key)).status).toBe(404);
    expect((await call("POST", "/api/public/dataset-items", a.key, { datasetName: "nope", input: "x" })).status).toBe(404);

    expect((await call("GET", "/api/public/dataset-items/item-2", a.key)).json).toMatchObject({ id: "item-2", input: "hi", datasetName: "qa" });
    const b = await project("beta");
    expect((await call("GET", "/api/public/dataset-items/item-2", b.key)).status).toBe(404);
    expect((await call("DELETE", "/api/public/dataset-items/item-2", b.key)).status).toBe(404);

    const del = await call("DELETE", "/api/public/dataset-items/item-2", a.key);
    expect(del.status).toBe(200);
    expect(del.json.message).toMatch(/deleted/);
    expect((await call("GET", "/api/public/dataset-items/item-2", a.key)).status).toBe(404);
    // The native view sees the same items.
    expect((await call("GET", "/v1/eval-datasets/qa", a.key)).json.items.map((i: Json) => i.id)).toEqual(["item-1", "item-3"]);
  });
});

describe("dataset runs", () => {
  it("a run item creates the run on first use; the same runName reuses it", async () => {
    const a = await project("alpha");
    await seedDataset(a.key, "qa", [{ id: "i1", input: "q1" }, { id: "i2", input: "q2" }]);
    await seedTrace(a.key, "tr-1", { output: "a1", latencyMs: 100, cost: 0.001 });
    await seedTrace(a.key, "tr-2", { output: "a2", latencyMs: 100, cost: 0.001 });

    const first = await call("POST", "/api/public/dataset-run-items", a.key, {
      runName: "v1", runDescription: "baseline", metadata: { model: "m1" }, datasetItemId: "i1", traceId: "tr-1",
    });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ datasetRunName: "v1", datasetItemId: "i1", traceId: "tr-1", observationId: null });
    expect(typeof first.json.id).toBe("string");
    expect(typeof first.json.datasetRunId).toBe("string");

    // observationId alone is enough: the trace comes from the observation.
    const second = await call("POST", "/api/public/dataset-run-items", a.key, { runName: "v1", datasetItemId: "i2", observationId: "tr-2-gen" });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ datasetRunId: first.json.datasetRunId, traceId: "tr-2", observationId: "tr-2-gen" });

    const runs = await call("GET", "/api/public/datasets/qa/runs", a.key);
    expect(runs.json.meta).toMatchObject({ page: 1, totalItems: 1, totalPages: 1 });
    expect(runs.json.data[0]).toMatchObject({
      id: first.json.datasetRunId, name: "v1", description: "baseline", metadata: { model: "m1" }, datasetName: "qa",
    });

    const run = await call("GET", "/api/public/datasets/qa/runs/v1", a.key);
    expect(run.status).toBe(200);
    expect(run.json).toMatchObject({ name: "v1", datasetName: "qa" });
    expect(run.json.datasetRunItems.map((i: Json) => [i.datasetItemId, i.traceId])).toEqual([["i1", "tr-1"], ["i2", "tr-2"]]);

    const ds = await call("GET", "/api/public/v2/datasets/qa", a.key);
    const items = await call("GET", `/api/public/dataset-run-items?datasetId=${ds.json.id}&runName=v1`, a.key);
    expect(items.json.meta.totalItems).toBe(2);

    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "v1", datasetItemId: "i1" })).status).toBe(400);
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { datasetItemId: "i1", traceId: "tr-1" })).status).toBe(400);
    // A trace the SDK has not flushed yet is accepted (Langfuse links before spans are exported).
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "v2", datasetItemId: "i1", traceId: "not-yet-ingested" })).status).toBe(200);
  });

  it("refuses another project's dataset item, trace or observation with 404", async () => {
    const a = await project("alpha");
    const b = await project("beta");
    await seedDataset(a.key, "qa", [{ id: "i1", input: "q1" }]);
    await seedDataset(b.key, "qa", [{ id: "b-item", input: "q1" }]);
    await seedTrace(a.key, "tr-a", { output: "x", latencyMs: 10, cost: 0 });
    await seedTrace(b.key, "tr-b", { output: "y", latencyMs: 10, cost: 0 });

    // b cannot link a's item, even with its own trace.
    expect((await call("POST", "/api/public/dataset-run-items", b.key, { runName: "r", datasetItemId: "i1", traceId: "tr-b" })).status).toBe(404);
    // a cannot link b's trace or observation to its own item.
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "r", datasetItemId: "i1", traceId: "tr-b" })).status).toBe(404);
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "r", datasetItemId: "i1", observationId: "tr-b-gen" })).status).toBe(404);
    // Nothing was created by the refused calls.
    expect((await call("GET", "/api/public/datasets/qa/runs", a.key)).json.meta.totalItems).toBe(0);
    expect((await call("GET", "/api/public/datasets/qa/runs", b.key)).json.meta.totalItems).toBe(0);

    // b cannot read or delete a's runs.
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "r", datasetItemId: "i1", traceId: "tr-a" })).status).toBe(200);
    expect((await call("GET", "/api/public/datasets/qa/runs/r", b.key)).status).toBe(404);
    expect((await call("DELETE", "/api/public/datasets/qa/runs/r", b.key)).status).toBe(404);
    expect((await call("GET", "/v1/eval-datasets/qa/runs", b.key)).json.runs).toEqual([]);
  });

  it("compares runs: item count, avg latency, total cost, avg per score, and per-item outputs", async () => {
    const a = await project("alpha");
    await seedDataset(a.key, "qa", [{ id: "i1", input: "q1", expectedOutput: "e1" }, { id: "i2", input: "q2" }]);
    await seedTrace(a.key, "v1-1", { output: "old-1", latencyMs: 1000, cost: 0.01, scores: { accuracy: 1, helpful: 0.5 } });
    await seedTrace(a.key, "v1-2", { output: "old-2", latencyMs: 3000, cost: 0.02, scores: { accuracy: 0 } });
    await seedTrace(a.key, "v2-1", { output: "new-1", latencyMs: 500, cost: 0.004, scores: { accuracy: 1 } });
    await seedTrace(a.key, "v2-2", { output: "new-2", latencyMs: 700, cost: 0.006, scores: { accuracy: 1 } });
    for (const [run, item, trace] of [["v1", "i1", "v1-1"], ["v1", "i2", "v1-2"], ["v2", "i1", "v2-1"], ["v2", "i2", "v2-2"]]) {
      expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: run, datasetItemId: item, traceId: trace })).status).toBe(200);
    }

    const list = await call("GET", "/v1/eval-datasets/qa/runs", a.key);
    expect(list.status).toBe(200);
    const byName = Object.fromEntries(list.json.runs.map((r: Json) => [r.name, r]));
    expect(byName.v1).toMatchObject({ itemCount: 2, avgLatencyMs: 2000, scores: { accuracy: { avg: 0.5, count: 2 }, helpful: { avg: 0.5, count: 1 } } });
    expect(byName.v1.totalCostUsd).toBeCloseTo(0.03, 10);
    expect(byName.v2).toMatchObject({ itemCount: 2, avgLatencyMs: 600, scores: { accuracy: { avg: 1, count: 2 } } });
    expect(byName.v2.totalCostUsd).toBeCloseTo(0.01, 10);

    const cmp = await call("GET", "/v1/eval-datasets/qa/runs/compare?runs=v1,v2", a.key);
    expect(cmp.status).toBe(200);
    expect(cmp.json.runs.map((r: Json) => r.name).sort()).toEqual(["v1", "v2"]);
    expect(cmp.json.items).toHaveLength(2);
    const i1 = cmp.json.items.find((i: Json) => i.id === "i1");
    expect(i1).toMatchObject({ input: "q1", expectedOutput: "e1" });
    expect(i1.runs.v1).toMatchObject({ traceId: "v1-1", output: "old-1", latencyMs: 1000, scores: { accuracy: 1, helpful: 0.5 } });
    expect(i1.runs.v2).toMatchObject({ traceId: "v2-1", output: "new-1", latencyMs: 500, scores: { accuracy: 1 } });
    expect(i1.runs.v2.costUsd).toBeCloseTo(0.004, 10);

    expect((await call("GET", "/v1/eval-datasets/qa/runs/compare?runs=v1,nope", a.key)).status).toBe(404);
    expect((await call("GET", "/v1/eval-datasets/qa/runs/compare", a.key)).status).toBe(400);
    const tooMany = Array.from({ length: 11 }, (_, i) => `r${i}`).join(",");
    expect((await call("GET", `/v1/eval-datasets/qa/runs/compare?runs=${tooMany}`, a.key)).status).toBe(400);
  });

  it("accepts a run item before its trace is ingested; compare picks the trace up once it arrives", async () => {
    const a = await project("alpha");
    await seedDataset(a.key, "qa", [{ id: "i1", input: "q1" }, { id: "i2", input: "q2" }]);
    // The app links right after getting the trace id; the trace is ingested later.
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "v1", datasetItemId: "i1", traceId: "late-1" })).status).toBe(200);
    expect((await call("POST", "/api/public/dataset-run-items", a.key, { runName: "v1", datasetItemId: "i2", traceId: "never" })).status).toBe(200);

    let cmp = await call("GET", "/v1/eval-datasets/qa/runs/compare?runs=v1", a.key);
    expect(cmp.status).toBe(200);
    expect(cmp.json.runs[0]).toMatchObject({ itemCount: 2, avgLatencyMs: null, totalCostUsd: null, scores: {} });
    expect(cmp.json.items[0].runs.v1).toMatchObject({ traceId: "late-1", traceFound: false, output: null, latencyMs: null, costUsd: null });

    await seedTrace(a.key, "late-1", { output: "answer", latencyMs: 1200, cost: 0.002, scores: { accuracy: 1 } });
    cmp = await call("GET", "/v1/eval-datasets/qa/runs/compare?runs=v1", a.key);
    expect(cmp.json.runs[0]).toMatchObject({ itemCount: 2, avgLatencyMs: 1200, scores: { accuracy: { avg: 1, count: 1 } } });
    expect(cmp.json.runs[0].totalCostUsd).toBeCloseTo(0.002, 10);
    const [i1, i2] = cmp.json.items;
    expect(i1.runs.v1).toMatchObject({ traceFound: true, output: "answer", latencyMs: 1200, scores: { accuracy: 1 } });
    // A trace that never arrives stays empty.
    expect(i2.runs.v1).toMatchObject({ traceId: "never", traceFound: false, output: null, latencyMs: null, costUsd: null, scores: {} });

    // The late trace can't be claimed by another project afterwards.
    const b = await project("beta");
    const r = await call("POST", "/api/public/ingestion", b.key, { batch: [
      { id: "x", type: "trace-create", timestamp: iso(0), body: { id: "late-1", name: "hijack", output: "evil" } },
    ] });
    expect(r.json.errors).toHaveLength(1);
    cmp = await call("GET", "/v1/eval-datasets/qa/runs/compare?runs=v1", a.key);
    expect(cmp.json.items[0].runs.v1.output).toBe("answer");
  });

  it("deletes a run (Langfuse and native), and deleting the dataset removes its runs", async () => {
    const a = await project("alpha");
    await seedDataset(a.key, "qa", [{ id: "i1", input: "q1" }]);
    await seedTrace(a.key, "tr-1", { output: "x", latencyMs: 10, cost: 0 });
    for (const run of ["r1", "r2", "r3"]) {
      await call("POST", "/api/public/dataset-run-items", a.key, { runName: run, datasetItemId: "i1", traceId: "tr-1" });
    }

    const del = await call("DELETE", "/api/public/datasets/qa/runs/r1", a.key);
    expect(del.status).toBe(200);
    expect(del.json.message).toMatch(/deleted/);
    expect((await call("GET", "/api/public/datasets/qa/runs/r1", a.key)).status).toBe(404);
    expect((await call("DELETE", "/api/public/datasets/qa/runs/r1", a.key)).status).toBe(404);

    expect((await call("DELETE", "/v1/eval-datasets/qa/runs/r2", a.key)).status).toBe(204);
    expect((await call("GET", "/v1/eval-datasets/qa/runs", a.key)).json.runs.map((r: Json) => r.name)).toEqual(["r3"]);
    const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM dataset_run_items").first<{ n: number }>();
    expect(left!.n).toBe(1);

    expect((await call("DELETE", "/v1/eval-datasets/qa", a.key)).status).toBe(204);
    const runs = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM dataset_runs) + (SELECT COUNT(*) FROM dataset_run_items) AS n").first<{ n: number }>();
    expect(runs!.n).toBe(0);
  });
});

describe("dataset run stats at scale", () => {
  /** A project with an API key and a fixture dataset of `runs` runs seeded straight into the database. */
  async function fixture(runs: number, items = 20) {
    const a = await project("alpha");
    const fx = seedRunsFixture(env.DB, { projectId: a.id, runs, items, observationsPerTrace: 6, noiseTraces: 30 });
    return { a, fx };
  }

  function expectStats(actual: Json[], expected: ExpectedRunStats[]) {
    expect(actual.map((r) => r.name)).toEqual(expected.map((r) => r.name));
    actual.forEach((r, i) => {
      const e = expected[i]!;
      expect(r.itemCount).toBe(e.itemCount);
      // julianday() arithmetic can land a hair off the exact millisecond.
      if (e.avgLatencyMs === null) expect(r.avgLatencyMs).toBeNull();
      else expect(Math.abs(r.avgLatencyMs - e.avgLatencyMs)).toBeLessThanOrEqual(1);
      if (e.totalCostUsd === null) expect(r.totalCostUsd).toBeNull();
      else expect(r.totalCostUsd).toBeCloseTo(e.totalCostUsd, 9);
      expect(Object.keys(r.scores).sort()).toEqual(Object.keys(e.scores).sort());
      for (const [n, sc] of Object.entries(e.scores)) {
        expect(r.scores[n].count).toBe(sc.count);
        expect(r.scores[n].avg).toBeCloseTo(sc.avg, 9);
      }
    });
  }

  /** The pre-pagination statements (correlated subqueries per linked trace), kept as a reference for the aggregates. */
  function previousImplementation(projectId: string, datasetId: string) {
    const runIds = "(SELECT id FROM dataset_runs WHERE project_id = ? AND dataset_id = ?)";
    const traces = `(SELECT DISTINCT run_id, trace_id FROM dataset_run_items WHERE project_id = ? AND run_id IN ${runIds})`;
    const q = (sql: string, ...p: unknown[]) => env.DB.raw.prepare(sql).all(...(p as never[])) as Json[];
    const counts = q(`SELECT run_id, COUNT(DISTINCT dataset_item_id) AS n FROM dataset_run_items WHERE project_id = ? AND run_id IN ${runIds} GROUP BY run_id`,
      projectId, projectId, datasetId);
    const stats = q(`SELECT x.run_id, AVG(x.latency_ms) AS avg_latency_ms, SUM(x.cost) AS total_cost FROM (
        SELECT d.run_id,
          (SELECT (julianday(MAX(o.end_time)) - julianday(MIN(o.start_time))) * 86400000.0 FROM observations o WHERE o.project_id = ? AND o.trace_id = d.trace_id) AS latency_ms,
          (SELECT SUM(o.cost_usd) FROM observations o WHERE o.project_id = ? AND o.trace_id = d.trace_id) AS cost
        FROM ${traces} d) x GROUP BY x.run_id`, projectId, projectId, projectId, projectId, datasetId);
    const scores = q(`SELECT d.run_id, sc.name, AVG(sc.value) AS avg, COUNT(*) AS n
        FROM ${traces} d JOIN scores sc ON sc.trace_id = d.trace_id AND sc.project_id = ?
        WHERE sc.value IS NOT NULL AND sc.data_type <> 'CATEGORICAL' GROUP BY d.run_id, sc.name`, projectId, projectId, datasetId, projectId);
    const runs = q("SELECT * FROM dataset_runs WHERE project_id = ? AND dataset_id = ? ORDER BY created_at DESC LIMIT 200", projectId, datasetId);
    return runs.map((r) => {
      const st = stats.find((x) => x.run_id === r.id);
      return {
        name: r.name, itemCount: Number(counts.find((x) => x.run_id === r.id)?.n ?? 0),
        avgLatencyMs: st?.avg_latency_ms == null ? null : Math.round(st.avg_latency_ms),
        totalCostUsd: st?.total_cost ?? null,
        scores: Object.fromEntries(scores.filter((x) => x.run_id === r.id).map((x) => [x.name, { avg: x.avg, count: x.n }])),
      };
    });
  }

  it("reports the same per-run aggregates as the previous implementation and the fixture, page by page", async () => {
    const { a, fx } = await fixture(12);
    const all = await call("GET", `/v1/eval-datasets/${fx.datasetName}/runs`, a.key);
    expect(all.status).toBe(200);
    expect(all.json.meta).toEqual({ page: 1, limit: 50, totalItems: 12, totalPages: 1 });
    expectStats(all.json.runs, fx.expected);
    const previous = previousImplementation(a.id, fx.datasetId);
    all.json.runs.forEach((r: Json, i: number) => {
      const p = previous[i]!;
      expect({ name: r.name, itemCount: r.itemCount, avgLatencyMs: r.avgLatencyMs }).toEqual({ name: p.name, itemCount: p.itemCount, avgLatencyMs: p.avgLatencyMs });
      if (p.totalCostUsd === null) expect(r.totalCostUsd).toBeNull();
      else expect(r.totalCostUsd).toBeCloseTo(p.totalCostUsd, 12);
      expect(Object.keys(r.scores).sort()).toEqual(Object.keys(p.scores).sort());
      for (const [n, sc] of Object.entries(p.scores) as Array<[string, { avg: number; count: number }]>) {
        expect(r.scores[n]).toEqual({ avg: expect.closeTo(sc.avg, 12), count: sc.count });
      }
    });
    // Run 0 links traces without observations: no latency / cost / scores, but its items count.
    expect(all.json.runs.at(-1)).toMatchObject({ name: "run-000", itemCount: 20, avgLatencyMs: null, totalCostUsd: null, scores: {} });

    const pages: Json[] = [];
    for (let page = 1; page <= 3; page++) {
      const r = await call("GET", `/v1/eval-datasets/${fx.datasetName}/runs?page=${page}&limit=5`, a.key);
      expect(r.json.meta).toEqual({ page, limit: 5, totalItems: 12, totalPages: 3 });
      pages.push(...r.json.runs);
    }
    expectStats(pages, fx.expected);
  });

  it("paginates runs: 50 by default, at most 100, empty past the last page", async () => {
    const { a, fx } = await fixture(120, 2);
    const path = `/v1/eval-datasets/${fx.datasetName}/runs`;
    const first = await call("GET", path, a.key);
    expect(first.json.runs).toHaveLength(50);
    expect(first.json.runs[0].name).toBe("run-119"); // newest first
    expect(first.json.meta).toEqual({ page: 1, limit: 50, totalItems: 120, totalPages: 3 });
    const third = await call("GET", `${path}?page=3`, a.key);
    expect(third.json.runs.map((r: Json) => r.name)).toEqual(fx.expected.slice(100).map((r) => r.name));
    expect((await call("GET", `${path}?limit=1000`, a.key)).json.runs).toHaveLength(100);
    expect((await call("GET", `${path}?limit=abc&page=-2`, a.key)).json.meta).toMatchObject({ page: 1, limit: 50 });
    const past = await call("GET", `${path}?page=9`, a.key);
    expect(past.status).toBe(200);
    expect(past.json).toEqual({ runs: [], meta: { page: 9, limit: 50, totalItems: 120, totalPages: 3 } });
  });

  it("compares runs on the fixture: per-item latency and cost match each linked trace", async () => {
    const { a, fx } = await fixture(6);
    const cmp = await call("GET", `/v1/eval-datasets/${fx.datasetName}/runs/compare?runs=run-005,run-000`, a.key);
    expect(cmp.status).toBe(200);
    expectStats(cmp.json.runs, fx.expected.filter((r) => ["run-005", "run-000"].includes(r.name)));
    expect(cmp.json.items).toHaveLength(20);
    for (const item of cmp.json.items) {
      for (const run of ["run-005", "run-000"]) {
        const cell = item.runs[run];
        const e = fx.traces.get(cell.traceId)!;
        if (e.latencyMs === null) expect(cell.latencyMs).toBeNull();
        else expect(Math.abs(cell.latencyMs - e.latencyMs)).toBeLessThanOrEqual(1);
        if (e.costUsd === null) expect(cell.costUsd).toBeNull();
        else expect(cell.costUsd).toBeCloseTo(e.costUsd, 9);
      }
      expect(Object.keys(item.runs["run-005"].scores).sort()).toEqual(["accuracy", "helpful", "label"]);
      expect(item.runs["run-000"].scores).toEqual({});
    }
  });

  it("reads observations and scores through the (project_id, trace_id) indexes", async () => {
    const { a, fx } = await fixture(3, 3);
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const prepare = env.DB.prepare;
    env.DB.prepare = ((sql: string) => {
      const st = prepare(sql);
      const bind = st.bind.bind(st);
      st.bind = ((...params: unknown[]) => { seen.push({ sql, params }); return bind(...params); }) as typeof st.bind;
      return st;
    }) as typeof prepare;
    expect((await call("GET", `/v1/eval-datasets/${fx.datasetName}/runs`, a.key)).status).toBe(200);
    expect((await call("GET", `/v1/eval-datasets/${fx.datasetName}/runs/compare?runs=run-001,run-002`, a.key)).status).toBe(200);
    env.DB.prepare = prepare;

    const plans = seen
      .filter(({ sql }) => /\b(o|sc)\.trace_id\b|FROM scores/.test(sql))
      .map(({ sql, params }) => (env.DB.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...(params as never[])) as Array<{ detail: string }>)
        .map((r) => r.detail).join("\n"));
    expect(plans.length).toBeGreaterThanOrEqual(4);
    for (const plan of plans) {
      // Never a walk over every observation / score of the project per trace.
      expect(plan).not.toMatch(/idx_observations_project_start|idx_scores_project_ts|SCAN (o|sc|observations|scores)\b/);
      expect(plan).toMatch(/idx_(observations|scores)_project_trace/);
    }
  });
});

describe("Langfuse JS SDK against the dataset endpoints", () => {
  it("api.datasets.create, dataset.createItem and paginated dataset.get", async () => {
    const a = await project("alpha");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      worker.fetch(new Request(input as RequestInfo, init), env as never, {} as never));
    const langfuse = new LangfuseClient({ publicKey: a.publicKey, secretKey: a.secretKey, baseUrl: "http://local" });

    const ds = await langfuse.api.datasets.create({ name: "sdk-set", description: "from the SDK" });
    expect(ds).toMatchObject({ name: "sdk-set", description: "from the SDK", projectId: a.id });
    for (const n of [1, 2, 3]) {
      const item = await langfuse.dataset.createItem({ datasetName: "sdk-set", id: `sdk-${n}`, input: { n }, expectedOutput: n * 2 });
      expect(item).toMatchObject({ id: `sdk-${n}`, datasetName: "sdk-set", status: "ACTIVE" });
    }
    const fetched = await langfuse.dataset.get("sdk-set", { fetchItemsPageSize: 2 });
    expect(fetched.id).toBe(ds.id);
    expect(fetched.items.map((i) => i.id)).toEqual(["sdk-1", "sdk-2", "sdk-3"]);
    expect(fetched.items[2]).toMatchObject({ input: { n: 3 }, expectedOutput: 6 });
  });
});
