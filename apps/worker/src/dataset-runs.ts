/**
 * Dataset runs (experiments) and the Langfuse public dataset endpoints.
 *
 * A run is one pass of an application version over an eval dataset; each run
 * item links a dataset item to the trace the app produced for it. Runs are
 * compared by item count, average trace latency, total trace cost and the
 * average of each numeric score on the linked traces.
 *
 * Langfuse-compatible, mounted at `/api/public` (project basic auth):
 *   POST|GET  /v2/datasets                     create (upsert by name) / list
 *   GET       /v2/datasets/:name
 *   POST|GET  /dataset-items                   upsert by id / list (?datasetName&sourceTraceId&sourceObservationId&page&limit)
 *   GET|DELETE /dataset-items/:id
 *   POST|GET  /dataset-run-items               link an item to a trace (creates the run on first use) / list (?datasetId&runName)
 *   GET       /datasets/:name/runs             paginated runs
 *   GET|DELETE /datasets/:name/runs/:run       run with its datasetRunItems / delete it
 *
 * Native routes (`/v1/eval-datasets/:name/runs…`) live in eval-api.ts and use
 * listRunsWithStats / compareRuns / deleteRun from here.
 */
import { Hono, type Context } from "hono";
import type { Env } from "./types.js";
import { s } from "./tracing-api.js";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { ValidationError } from "./tracing-store.js";
import { Conflict, NotFound, datasetByName, json, rowToItem, upsertDatasetItem, type Row } from "./eval-datasets-store.js";

const requireStr = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new ValidationError(`${field} is required`);
  return v.trim();
};

/** Most runs one comparison takes (keeps bound parameters far below D1's 100). */
export const MAX_COMPARE_RUNS = 10;

// --- runs ------------------------------------------------------------------------

function rowToRun(r: Row, datasetName: unknown) {
  return {
    id: r.id, name: r.name, description: r.description ?? null, metadata: json(r.metadata, {}),
    datasetId: r.dataset_id, datasetName, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

function rowToRunItem(r: Row, runName: unknown) {
  return {
    id: r.id, datasetRunId: r.run_id, datasetRunName: runName, datasetItemId: r.dataset_item_id,
    traceId: r.trace_id, observationId: r.observation_id ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

async function runByName(env: Env, projectId: string, ds: Row, name: string): Promise<Row> {
  const run = await env.DB.prepare("SELECT * FROM dataset_runs WHERE project_id = ? AND dataset_id = ? AND name = ?")
    .bind(projectId, ds.id, name).first<Row>();
  if (!run) throw new NotFound(`run "${name}" not found in dataset "${String(ds.name)}"`);
  return run;
}

/**
 * Langfuse createDatasetRunItem: link a dataset item to the trace (and
 * optionally the observation) a run produced for it, creating the run on
 * first use of its name. The item must be in the caller's project, and so
 * must the trace / observation when they are already ingested; ids that are
 * not ingested yet are accepted, since SDKs link before their spans flush.
 */
export async function createRunItem(env: Env, projectId: string, b: Row) {
  const runName = requireStr(b.runName, "runName");
  const datasetItemId = requireStr(b.datasetItemId, "datasetItemId");
  const item = await env.DB.prepare(
    `SELECT i.id, i.dataset_id, d.name AS dataset_name FROM eval_dataset_items i JOIN eval_datasets d ON d.id = i.dataset_id
     WHERE i.project_id = ? AND i.id = ?`,
  ).bind(projectId, datasetItemId).first<Row>();
  if (!item) throw new NotFound(`dataset item "${datasetItemId}" not found`);

  let traceId = s(b.traceId) ?? null;
  const observationId = s(b.observationId) ?? null;
  if (observationId) {
    const o = await env.DB.prepare("SELECT trace_id, project_id FROM observations WHERE id = ?").bind(observationId).first<Row>();
    if (o && o.project_id !== projectId) throw new NotFound(`observation "${observationId}" not found`);
    if (o && traceId && traceId !== o.trace_id) throw new ValidationError(`observation "${observationId}" is not in trace "${traceId}"`);
    if (o) traceId ??= String(o.trace_id);
  }
  if (!traceId) throw new ValidationError("traceId is required");
  const t = await env.DB.prepare("SELECT project_id FROM traces WHERE id = ?").bind(traceId).first<Row>();
  if (t && t.project_id !== projectId) throw new NotFound(`trace "${traceId}" not found`);

  const ts = new Date().toISOString();
  const description = s(b.runDescription) ?? null;
  const metadata = b.metadata === undefined || b.metadata === null ? null : JSON.stringify(b.metadata);
  // Create on first use; later calls may update description / metadata (Langfuse upsert).
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO dataset_runs (id, project_id, dataset_id, name, description, metadata, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (project_id, dataset_id, name) DO NOTHING`,
    ).bind(crypto.randomUUID(), projectId, item.dataset_id, runName, description, metadata ?? "{}", ts, ts),
    env.DB.prepare(
      `UPDATE dataset_runs SET description = COALESCE(?, description), metadata = COALESCE(?, metadata), updated_at = ?
       WHERE project_id = ? AND dataset_id = ? AND name = ?`,
    ).bind(description, metadata, ts, projectId, item.dataset_id, runName),
  ]);
  const run = await env.DB.prepare("SELECT id FROM dataset_runs WHERE project_id = ? AND dataset_id = ? AND name = ?")
    .bind(projectId, item.dataset_id, runName).first<Row>();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO dataset_run_items (id, project_id, run_id, dataset_item_id, trace_id, observation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, projectId, run!.id, datasetItemId, traceId, observationId, ts, ts).run();
  return {
    id, datasetRunId: run!.id, datasetRunName: runName, datasetItemId, traceId, observationId,
    createdAt: ts, updatedAt: ts,
  };
}

/** Delete one run and its items. */
export async function deleteRun(env: Env, projectId: string, ds: Row, runName: string): Promise<void> {
  const run = await runByName(env, projectId, ds, runName);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM dataset_run_items WHERE project_id = ? AND run_id = ?").bind(projectId, run.id),
    env.DB.prepare("DELETE FROM dataset_runs WHERE project_id = ? AND id = ?").bind(projectId, run.id),
  ]);
}

/** Statements removing every run of a dataset (for deleting the dataset). */
export function deleteRunsStatements(env: Env, ds: Row) {
  return [
    env.DB.prepare(
      "DELETE FROM dataset_run_items WHERE project_id = ? AND run_id IN (SELECT id FROM dataset_runs WHERE project_id = ? AND dataset_id = ?)",
    ).bind(ds.project_id, ds.project_id, ds.id),
    env.DB.prepare("DELETE FROM dataset_runs WHERE project_id = ? AND dataset_id = ?").bind(ds.project_id, ds.id),
  ];
}

// --- run statistics ----------------------------------------------------------------

/** Trace latency like the trace list's `latencyMs`: latest observation end minus earliest start. */
const LATENCY_MS = "(julianday(MAX(o.end_time)) - julianday(MIN(o.start_time))) * 86400000.0";

/** Run ids passed as one JSON array parameter, so a page of runs never nears D1's 100 bound parameters. */
const RUN_IDS = "SELECT value FROM json_each(?)";

/** Default and largest page of runs in listRunsWithStats. */
export const DEFAULT_RUNS_LIMIT = 50;
export const MAX_RUNS_LIMIT = 100;

const roundMs = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));

export interface RunStats {
  id: unknown; name: unknown; description: unknown; metadata: unknown; createdAt: unknown; updatedAt: unknown;
  itemCount: number; avgLatencyMs: number | null; totalCostUsd: number | null;
  scores: Record<string, { avg: number; count: number }>;
}

export interface RunsPage { page: number; limit: number; totalItems: number; totalPages: number }

/**
 * One page of a dataset's runs (newest first; page from 1, limit default 50,
 * at most 100), optionally only those named, with per-run aggregates over the
 * linked traces. Aggregates are computed for the returned page only: three
 * grouped queries keyed by the page's run ids, each reading the run items by
 * idx_dataset_run_items_run and observations / scores by (project_id, trace_id).
 */
export async function listRunsWithStats(
  env: Env, projectId: string, ds: Row, opts: { names?: string[]; page?: number; limit?: number } = {},
): Promise<{ runs: RunStats[]; meta: RunsPage }> {
  const page = Math.max(Math.trunc(opts.page ?? 1) || 1, 1);
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? DEFAULT_RUNS_LIMIT) || DEFAULT_RUNS_LIMIT, 1), MAX_RUNS_LIMIT);
  const byName = opts.names ? ` AND name IN (${opts.names.map(() => "?").join(", ")})` : "";
  const where = `project_id = ? AND dataset_id = ?${byName}`;
  const params = [projectId, ds.id, ...(opts.names ?? [])];
  const [total, rows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM dataset_runs WHERE ${where}`).bind(...params).first<Row>(),
    env.DB.prepare(`SELECT * FROM dataset_runs WHERE ${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
      .bind(...params, limit, (page - 1) * limit).all<Row>(),
  ]);
  const totalItems = Number(total?.n ?? 0);
  const meta = { page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) };
  const runs = rows.results;
  if (runs.length === 0) return { runs: [], meta };

  const ids = JSON.stringify(runs.map((r) => r.id));
  const linked = `SELECT DISTINCT run_id, trace_id FROM dataset_run_items WHERE project_id = ? AND run_id IN (${RUN_IDS})`;
  const [counts, stats, scores] = await Promise.all([
    env.DB.prepare(
      `SELECT run_id, COUNT(DISTINCT dataset_item_id) AS n FROM dataset_run_items WHERE project_id = ? AND run_id IN (${RUN_IDS}) GROUP BY run_id`,
    ).bind(projectId, ids).all<Row>(),
    // Per linked trace, one index range of its observations (no correlated subquery per trace); then per run.
    env.DB.prepare(
      `WITH d AS (${linked})
       SELECT t.run_id, AVG(t.latency_ms) AS avg_latency_ms, SUM(t.cost) AS total_cost FROM (
         SELECT d.run_id, ${LATENCY_MS} AS latency_ms, SUM(o.cost_usd) AS cost
         FROM d LEFT JOIN observations o ON o.project_id = ? AND o.trace_id = d.trace_id
         GROUP BY d.run_id, d.trace_id
       ) t GROUP BY t.run_id`,
    ).bind(projectId, ids, projectId).all<Row>(),
    env.DB.prepare(
      `WITH d AS (${linked})
       SELECT d.run_id, sc.name, AVG(sc.value) AS avg, COUNT(*) AS n
       FROM d JOIN scores sc ON sc.project_id = ? AND sc.trace_id = d.trace_id
       WHERE sc.value IS NOT NULL AND sc.data_type <> 'CATEGORICAL'
       GROUP BY d.run_id, sc.name ORDER BY sc.name`,
    ).bind(projectId, ids, projectId).all<Row>(),
  ]);
  const countOf = new Map(counts.results.map((r) => [r.run_id, Number(r.n)]));
  const statsOf = new Map(stats.results.map((r) => [r.run_id, r]));
  const scoresOf = new Map<unknown, RunStats["scores"]>();
  for (const r of scores.results) {
    const m = scoresOf.get(r.run_id) ?? {};
    m[String(r.name)] = { avg: Number(r.avg), count: Number(r.n) };
    scoresOf.set(r.run_id, m);
  }
  return {
    meta,
    runs: runs.map((r) => {
      const st = statsOf.get(r.id);
      return {
        id: r.id, name: r.name, description: r.description ?? null, metadata: json(r.metadata, {}),
        createdAt: r.created_at, updatedAt: r.updated_at,
        itemCount: countOf.get(r.id) ?? 0,
        avgLatencyMs: roundMs(st?.avg_latency_ms),
        totalCostUsd: st?.total_cost === null || st?.total_cost === undefined ? null : Number(st.total_cost),
        scores: scoresOf.get(r.id) ?? {},
      };
    }),
  };
}

/**
 * Side-by-side comparison of named runs: their aggregates plus, per dataset
 * item, each run's linked trace (latest link wins), its output, latency, cost
 * and scores. Items without a link in any of the runs are left out unless active.
 */
export async function compareRuns(env: Env, projectId: string, ds: Row, names: string[]) {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (unique.length === 0) throw new ValidationError("runs is required (comma-separated run names)");
  if (unique.length > MAX_COMPARE_RUNS) throw new ValidationError(`at most ${MAX_COMPARE_RUNS} runs can be compared`);
  const { runs } = await listRunsWithStats(env, projectId, ds, { names: unique, limit: MAX_COMPARE_RUNS });
  const missing = unique.filter((n) => !runs.some((r) => r.name === n));
  if (missing.length) throw new NotFound(`run "${missing[0]}" not found in dataset "${String(ds.name)}"`);
  const runName = new Map(runs.map((r) => [r.id, String(r.name)]));

  const ids = JSON.stringify(runs.map((r) => r.id));
  const linkedTraces = `SELECT trace_id FROM dataset_run_items WHERE project_id = ? AND run_id IN (${RUN_IDS})`;
  const [links, traceStats, scores, items] = await Promise.all([
    env.DB.prepare(
      `SELECT ri.run_id, ri.dataset_item_id, ri.trace_id, ri.observation_id,
         t.output AS trace_output, t.id AS known_trace, o.output AS observation_output
       FROM dataset_run_items ri
       LEFT JOIN traces t ON t.id = ri.trace_id AND t.project_id = ri.project_id
       LEFT JOIN observations o ON o.id = ri.observation_id AND o.project_id = ri.project_id
       WHERE ri.project_id = ? AND ri.run_id IN (${RUN_IDS})
       ORDER BY ri.created_at ASC, ri.rowid ASC`,
    ).bind(projectId, ids).all<Row>(),
    // Latency and cost per linked trace in one grouped pass over their observations.
    env.DB.prepare(
      `SELECT o.trace_id, ${LATENCY_MS} AS latency_ms, SUM(o.cost_usd) AS cost
       FROM observations o WHERE o.project_id = ? AND o.trace_id IN (${linkedTraces}) GROUP BY o.trace_id`,
    ).bind(projectId, projectId, ids).all<Row>(),
    // Sorted in JS: an SQL ORDER BY timestamp makes SQLite walk idx_scores_project_ts over every score of the project.
    env.DB.prepare(
      `SELECT trace_id, name, value, string_value, timestamp FROM scores WHERE project_id = ? AND trace_id IN (${linkedTraces})`,
    ).bind(projectId, projectId, ids).all<Row>(),
    env.DB.prepare("SELECT * FROM eval_dataset_items WHERE project_id = ? AND dataset_id = ? ORDER BY created_at ASC, rowid ASC")
      .bind(projectId, ds.id).all<Row>(),
  ]);

  const scoresOf = new Map<unknown, Record<string, unknown>>();
  const byTime = scores.results.sort((x, y) => (String(x.timestamp) < String(y.timestamp) ? -1 : String(x.timestamp) > String(y.timestamp) ? 1 : 0));
  for (const r of byTime) {
    const m = scoresOf.get(r.trace_id) ?? {};
    m[String(r.name)] = r.value ?? r.string_value ?? null; // latest wins
    scoresOf.set(r.trace_id, m);
  }
  const statsOf = new Map(traceStats.results.map((r) => [r.trace_id, r]));
  type Cell = { traceId: unknown; observationId: unknown; traceFound: boolean; output: unknown; latencyMs: number | null; costUsd: number | null; scores: Record<string, unknown> };
  const cells = new Map<unknown, Record<string, Cell>>();
  for (const l of links.results) {
    const byRun = cells.get(l.dataset_item_id) ?? {};
    const st = statsOf.get(l.trace_id);
    byRun[runName.get(l.run_id)!] = {
      traceId: l.trace_id, observationId: l.observation_id ?? null, traceFound: l.known_trace != null,
      output: json(l.observation_id && l.observation_output != null ? l.observation_output : l.trace_output),
      latencyMs: roundMs(st?.latency_ms), costUsd: st?.cost === null || st?.cost === undefined ? null : Number(st.cost),
      scores: scoresOf.get(l.trace_id) ?? {},
    };
    cells.set(l.dataset_item_id, byRun);
  }
  return {
    runs,
    items: items.results
      .filter((i) => cells.has(i.id) || i.status === "ACTIVE")
      .map((i) => ({
        id: i.id, input: json(i.input), expectedOutput: json(i.expected_output), status: i.status,
        runs: Object.fromEntries(unique.map((n) => [n, cells.get(i.id)?.[n] ?? null])),
      })),
  };
}

// --- Langfuse public API -------------------------------------------------------------

export const langfuseDatasetsApi = new Hono<AppEnv>();
for (const path of [
  "/v2/datasets", "/v2/datasets/*", "/dataset-items", "/dataset-items/*", "/dataset-run-items", "/datasets/*",
]) {
  langfuseDatasetsApi.use(path, requireProject);
}
langfuseDatasetsApi.onError((err, c) => {
  if (err instanceof NotFound) return c.json({ error: err.message, message: err.message }, 404);
  if (err instanceof Conflict) return c.json({ error: err.message, message: err.message }, 409);
  if (err instanceof ValidationError) return c.json({ error: err.message, message: err.message }, 400);
  if (err instanceof SyntaxError) return c.json({ error: "invalid JSON", message: "invalid JSON" }, 400);
  throw err;
});

/** Langfuse page / limit (page starts at 1, limit at most 100, default 50). */
function paging(c: Context) {
  const page = Math.max(Number.parseInt(c.req.query("page") ?? "", 10) || 1, 1);
  const limit = Math.min(Math.max(Number.parseInt(c.req.query("limit") ?? "", 10) || 50, 1), 100);
  return { page, limit, offset: (page - 1) * limit };
}
const meta = (page: number, limit: number, totalItems: number) => ({ page, limit, totalItems, totalPages: Math.ceil(totalItems / limit) });

function toLangfuseDataset(r: Row) {
  return {
    id: r.id, name: r.name, description: r.description === "" ? null : (r.description ?? null),
    metadata: json(r.metadata, {}), inputSchema: null, expectedOutputSchema: null,
    projectId: r.project_id, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
const toLangfuseItem = (r: Row) => ({ ...rowToItem(r), datasetName: r.dataset_name });

const body = async (c: Context): Promise<Row> => {
  const b = await c.req.json<unknown>();
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new ValidationError("body must be a JSON object");
  return b as Row;
};

langfuseDatasetsApi.post("/v2/datasets", async (c) => {
  const b = await body(c);
  const name = requireStr(b.name, "name");
  const projectId = projectOf(c);
  const ts = new Date().toISOString();
  // Langfuse upserts by name: an existing dataset gets the given description / metadata.
  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO eval_datasets (id, project_id, name, description, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, name) DO NOTHING`,
    ).bind(crypto.randomUUID(), projectId, name, s(b.description) ?? "", JSON.stringify(b.metadata ?? {}), ts, ts),
    c.env.DB.prepare(
      "UPDATE eval_datasets SET description = COALESCE(?, description), metadata = COALESCE(?, metadata), updated_at = ? WHERE project_id = ? AND name = ?",
    ).bind(s(b.description) ?? null, b.metadata === undefined || b.metadata === null ? null : JSON.stringify(b.metadata), ts, projectId, name),
  ]);
  return c.json(toLangfuseDataset(await datasetByName(c.env, projectId, name)));
});

langfuseDatasetsApi.get("/v2/datasets", async (c) => {
  const { page, limit, offset } = paging(c);
  const projectId = projectOf(c);
  const [total, rows] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM eval_datasets WHERE project_id = ?").bind(projectId).first<Row>(),
    c.env.DB.prepare("SELECT * FROM eval_datasets WHERE project_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?")
      .bind(projectId, limit, offset).all<Row>(),
  ]);
  return c.json({ data: rows.results.map(toLangfuseDataset), meta: meta(page, limit, Number(total?.n ?? 0)) });
});

langfuseDatasetsApi.get("/v2/datasets/:name", async (c) => {
  return c.json(toLangfuseDataset(await datasetByName(c.env, projectOf(c), c.req.param("name"))));
});

const ITEM_SELECT = "SELECT i.*, d.name AS dataset_name FROM eval_dataset_items i JOIN eval_datasets d ON d.id = i.dataset_id";

async function itemById(env: Env, projectId: string, id: string): Promise<Row> {
  const r = await env.DB.prepare(`${ITEM_SELECT} WHERE i.project_id = ? AND i.id = ?`).bind(projectId, id).first<Row>();
  if (!r) throw new NotFound(`dataset item "${id}" not found`);
  return r;
}

langfuseDatasetsApi.post("/dataset-items", async (c) => {
  const b = await body(c);
  const projectId = projectOf(c);
  const ds = await datasetByName(c.env, projectId, requireStr(b.datasetName, "datasetName"));
  const { id } = await upsertDatasetItem(c.env, projectId, ds, b);
  return c.json(toLangfuseItem(await itemById(c.env, projectId, id)));
});

langfuseDatasetsApi.get("/dataset-items", async (c) => {
  const { page, limit, offset } = paging(c);
  const projectId = projectOf(c);
  const where = ["i.project_id = ?"];
  const params: unknown[] = [projectId];
  const datasetName = c.req.query("datasetName");
  if (datasetName) { where.push("i.dataset_id = ?"); params.push((await datasetByName(c.env, projectId, datasetName)).id); }
  const sourceTraceId = c.req.query("sourceTraceId");
  if (sourceTraceId) { where.push("i.source_trace_id = ?"); params.push(sourceTraceId); }
  const sourceObservationId = c.req.query("sourceObservationId");
  if (sourceObservationId) { where.push("i.source_observation_id = ?"); params.push(sourceObservationId); }
  const w = where.join(" AND ");
  const [total, rows] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM eval_dataset_items i WHERE ${w}`).bind(...params).first<Row>(),
    c.env.DB.prepare(`${ITEM_SELECT} WHERE ${w} ORDER BY i.created_at ASC, i.rowid ASC LIMIT ? OFFSET ?`).bind(...params, limit, offset).all<Row>(),
  ]);
  return c.json({ data: rows.results.map(toLangfuseItem), meta: meta(page, limit, Number(total?.n ?? 0)) });
});

langfuseDatasetsApi.get("/dataset-items/:id", async (c) => {
  return c.json(toLangfuseItem(await itemById(c.env, projectOf(c), c.req.param("id"))));
});

langfuseDatasetsApi.delete("/dataset-items/:id", async (c) => {
  const projectId = projectOf(c);
  const item = await itemById(c.env, projectId, c.req.param("id"));
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM dataset_run_items WHERE project_id = ? AND dataset_item_id = ?").bind(projectId, item.id),
    c.env.DB.prepare("DELETE FROM eval_dataset_items WHERE project_id = ? AND id = ?").bind(projectId, item.id),
  ]);
  return c.json({ message: "Dataset item successfully deleted" });
});

langfuseDatasetsApi.post("/dataset-run-items", async (c) => {
  return c.json(await createRunItem(c.env, projectOf(c), await body(c)));
});

langfuseDatasetsApi.get("/dataset-run-items", async (c) => {
  const projectId = projectOf(c);
  const datasetId = requireStr(c.req.query("datasetId"), "datasetId");
  const runName = requireStr(c.req.query("runName"), "runName");
  const ds = await c.env.DB.prepare("SELECT * FROM eval_datasets WHERE project_id = ? AND id = ?").bind(projectId, datasetId).first<Row>();
  if (!ds) throw new NotFound(`dataset "${datasetId}" not found`);
  const run = await runByName(c.env, projectId, ds, runName);
  const { page, limit, offset } = paging(c);
  const [total, rows] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM dataset_run_items WHERE project_id = ? AND run_id = ?").bind(projectId, run.id).first<Row>(),
    c.env.DB.prepare("SELECT * FROM dataset_run_items WHERE project_id = ? AND run_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?")
      .bind(projectId, run.id, limit, offset).all<Row>(),
  ]);
  return c.json({ data: rows.results.map((r) => rowToRunItem(r, run.name)), meta: meta(page, limit, Number(total?.n ?? 0)) });
});

langfuseDatasetsApi.get("/datasets/:name/runs", async (c) => {
  const projectId = projectOf(c);
  const ds = await datasetByName(c.env, projectId, c.req.param("name"));
  const { page, limit, offset } = paging(c);
  const [total, rows] = await Promise.all([
    c.env.DB.prepare("SELECT COUNT(*) AS n FROM dataset_runs WHERE project_id = ? AND dataset_id = ?").bind(projectId, ds.id).first<Row>(),
    c.env.DB.prepare("SELECT * FROM dataset_runs WHERE project_id = ? AND dataset_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?")
      .bind(projectId, ds.id, limit, offset).all<Row>(),
  ]);
  return c.json({ data: rows.results.map((r) => rowToRun(r, ds.name)), meta: meta(page, limit, Number(total?.n ?? 0)) });
});

langfuseDatasetsApi.get("/datasets/:name/runs/:run", async (c) => {
  const projectId = projectOf(c);
  const ds = await datasetByName(c.env, projectId, c.req.param("name"));
  const run = await runByName(c.env, projectId, ds, c.req.param("run"));
  const { results } = await c.env.DB.prepare("SELECT * FROM dataset_run_items WHERE project_id = ? AND run_id = ? ORDER BY created_at ASC, rowid ASC")
    .bind(projectId, run.id).all<Row>();
  return c.json({ ...rowToRun(run, ds.name), datasetRunItems: results.map((r) => rowToRunItem(r, run.name)) });
});

langfuseDatasetsApi.delete("/datasets/:name/runs/:run", async (c) => {
  const projectId = projectOf(c);
  await deleteRun(c.env, projectId, await datasetByName(c.env, projectId, c.req.param("name")), c.req.param("run"));
  return c.json({ message: "Dataset run successfully deleted" });
});
