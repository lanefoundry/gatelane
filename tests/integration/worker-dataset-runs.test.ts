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
