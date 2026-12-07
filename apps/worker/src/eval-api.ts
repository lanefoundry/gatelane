/**
 * Evaluation loop API (Langfuse parity, P3).
 *
 *   GET|POST        /v1/model-prices            custom prices (USD / 1M tokens)
 *   DELETE          /v1/model-prices/:id
 *   GET|POST        /v1/eval-datasets           editable datasets
 *   GET             /v1/eval-datasets/:name     dataset + items
 *   DELETE          /v1/eval-datasets/:name     delete the dataset and its items
 *   POST            /v1/eval-datasets/:name/items        add item (or copy from a trace / observation); an existing id is updated
 *   PATCH           /v1/eval-datasets/:name/items/:id    edit or archive an item
 *   POST            /v1/eval-datasets/:name/freeze       → immutable `datasets` row for the gate
 *   GET|POST        /v1/score-configs
 *   PATCH           /v1/score-configs/:id                archive / unarchive
 *   GET|POST        /v1/annotation-queues
 *   GET             /v1/annotation-queues/:id
 *   POST            /v1/annotation-queues/:id/items      enqueue traces / observations / sessions
 *   GET             /v1/annotation-queues/:id/items
 *   POST            /v1/annotation-queues/:id/next       claim the next pending item
 *   POST            /v1/annotation-queues/:id/items/:itemId/complete   submit scores
 *   DELETE          /v1/annotation-queues/:id/items/:itemId
 *   GET|POST        /v1/evaluators
 *   PATCH|DELETE    /v1/evaluators/:id                   DELETE also removes its job log
 *   POST            /v1/evaluators/:id/run               run now (optionally backfill with `since`)
 *   GET             /v1/evaluators/:id/jobs
 */
import { Hono } from "hono";
import type { Env } from "./types.js";
import { s, toScoreInput } from "./tracing-api.js";
import { isAdminRequest, projectOf, requireProject, type AppEnv } from "./auth.js";
import { OBSERVATION_TYPES, ValidationError, getTrace, insertScore, normalizeScore, rowToObservation } from "./tracing-store.js";
import { EVALUATOR_TARGETS, JUDGE_SCORE_TYPES, evaluatorFilterError, REPLY_FORMATS, rowToEvaluator, runEvaluatorWithJudge } from "./online-eval.js";
import { modelsFor } from "./llm-connections.js";
import { EncryptionUnavailable } from "./secrets.js";

export const evalApi = new Hono<AppEnv>();

for (const path of [
  "/model-prices", "/model-prices/*", "/eval-datasets", "/eval-datasets/*", "/score-configs", "/score-configs/*",
  "/annotation-queues", "/annotation-queues/*", "/evaluators", "/evaluators/*",
]) {
  evalApi.use(path, requireProject);
}

type Row = Record<string, unknown>;
const json = (v: unknown, fallback: unknown = null) => {
  if (typeof v !== "string") return v ?? fallback;
  try { return JSON.parse(v); } catch { return v; }
};
const toJson = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
const now = () => new Date().toISOString();
/** An ISO / RFC 3339 timestamp normalised to UTC (`…Z`); undefined when absent. */
const isoOrUndefined = (v: unknown, field: string): string | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (Number.isNaN(t)) throw new ValidationError(`${field} must be an ISO timestamp`);
  return new Date(t).toISOString();
};
const requireStr = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v.trim() === "") throw new ValidationError(`${field} is required`);
  return v.trim();
};

// --- model prices ------------------------------------------------------------

evalApi.get("/model-prices", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM model_prices WHERE project_id IS NULL OR project_id = ? ORDER BY created_at DESC")
    .bind(projectOf(c)).all<Row>();
  return c.json({
    prices: results.map((r) => ({
      id: r.id, modelPattern: r.model_pattern, inputPerMillion: r.input_per_million,
      outputPerMillion: r.output_per_million, cacheReadPerMillion: r.cache_read_per_million ?? null,
      cacheWritePerMillion: r.cache_write_per_million ?? null, startDate: r.start_date ?? null, createdAt: r.created_at,
      shared: r.project_id == null,
    })),
  });
});

evalApi.post("/model-prices", async (c) => {
  const b = await c.req.json<Row>();
  const pattern = requireStr(b.modelPattern, "modelPattern");
  try { new RegExp(pattern); } catch { throw new ValidationError("modelPattern is not a valid regex"); }
  const input = Number(b.inputPerMillion ?? 0);
  const output = Number(b.outputPerMillion ?? 0);
  const optional = (v: unknown) => (v === undefined || v === null || v === "" ? null : Number(v));
  const cacheRead = optional(b.cacheReadPerMillion);
  const cacheWrite = optional(b.cacheWritePerMillion);
  if ([input, output, cacheRead ?? 0, cacheWrite ?? 0].some((n) => !Number.isFinite(n) || n < 0)) {
    throw new ValidationError("prices must be non-negative numbers");
  }
  const startDate = isoOrUndefined(b.startDate, "startDate");
  // A shared price (every project) needs the admin token; otherwise the price belongs to the caller's project.
  const shared = b.shared === true;
  if (shared && !isAdminRequest(c.env, c.req.header("Authorization"))) {
    return c.json({ error: "only the admin token may add a price shared by every project" }, 403);
  }
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    `INSERT INTO model_prices (id, model_pattern, input_per_million, output_per_million, cache_read_per_million, cache_write_per_million, start_date, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, pattern, input, output, cacheRead, cacheWrite, startDate ?? null, shared ? null : projectOf(c)).run();
  return c.json({ id }, 201);
});

evalApi.delete("/model-prices/:id", async (c) => {
  const admin = isAdminRequest(c.env, c.req.header("Authorization"));
  await c.env.DB.prepare(`DELETE FROM model_prices WHERE id = ? AND (project_id = ?${admin ? " OR project_id IS NULL" : ""})`)
    .bind(c.req.param("id"), projectOf(c)).run();
  return c.body(null, 204);
});

// --- editable datasets ---------------------------------------------------------

function rowToItem(r: Row) {
  return {
    id: r.id,
    datasetId: r.dataset_id,
    input: json(r.input),
    expectedOutput: json(r.expected_output),
    metadata: json(r.metadata, {}),
    sourceTraceId: r.source_trace_id ?? null,
    sourceObservationId: r.source_observation_id ?? null,
    status: r.status,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function datasetByName(env: Env, projectId: string, name: string): Promise<Row> {
  const ds = await env.DB.prepare("SELECT * FROM eval_datasets WHERE project_id = ? AND name = ?").bind(projectId, name).first<Row>();
  if (!ds) throw new NotFound(`dataset "${name}" not found`);
  return ds;
}

class NotFound extends Error {}
evalApi.onError((err, c) => {
  if (err instanceof NotFound) return c.json({ error: err.message }, 404);
  if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
  if (err instanceof EncryptionUnavailable) return c.json({ error: err.message }, 503);
  if (err instanceof SyntaxError) return c.json({ error: "invalid JSON" }, 400);
  if (/UNIQUE constraint failed/.test(String(err))) return c.json({ error: "already exists" }, 409);
  throw err;
});

evalApi.get("/eval-datasets", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT d.*, (SELECT COUNT(*) FROM eval_dataset_items i WHERE i.dataset_id = d.id AND i.status = 'ACTIVE') AS item_count
     FROM eval_datasets d WHERE d.project_id = ? ORDER BY d.updated_at DESC`,
  ).bind(projectOf(c)).all<Row>();
  return c.json({
    datasets: results.map((r) => ({
      id: r.id, name: r.name, description: r.description, metadata: json(r.metadata, {}),
      itemCount: r.item_count, createdAt: r.created_at, updatedAt: r.updated_at,
    })),
  });
});

evalApi.post("/eval-datasets", async (c) => {
  const b = await c.req.json<Row>();
  const name = requireStr(b.name, "name");
  const id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO eval_datasets (id, project_id, name, description, metadata) VALUES (?, ?, ?, ?, ?)")
    .bind(id, projectOf(c), name, s(b.description) ?? "", JSON.stringify(b.metadata ?? {})).run();
  return c.json({ id, name }, 201);
});

evalApi.get("/eval-datasets/:name", async (c) => {
  const ds = await datasetByName(c.env, projectOf(c), c.req.param("name"));
  const status = c.req.query("status")?.toUpperCase();
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM eval_dataset_items WHERE dataset_id = ? ${status ? "AND status = ?" : ""} ORDER BY created_at ASC`,
  ).bind(...(status ? [ds.id, status] : [ds.id])).all<Row>();
  return c.json({
    id: ds.id, name: ds.name, description: ds.description, metadata: json(ds.metadata, {}),
    items: results.map(rowToItem),
  });
});

evalApi.delete("/eval-datasets/:name", async (c) => {
  const ds = await datasetByName(c.env, projectOf(c), c.req.param("name"));
  // Items first: they reference the dataset.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM eval_dataset_items WHERE dataset_id = ? AND project_id = ?").bind(ds.id, ds.project_id),
    c.env.DB.prepare("DELETE FROM eval_datasets WHERE id = ? AND project_id = ?").bind(ds.id, ds.project_id),
  ]);
  return c.body(null, 204);
});

evalApi.post("/eval-datasets/:name/items", async (c) => {
  const ds = await datasetByName(c.env, projectOf(c), c.req.param("name"));
  const b = await c.req.json<Row>();
  let input = b.input;
  let expected = b.expectedOutput;
  const sourceTraceId = s(b.sourceTraceId) ?? null;
  const sourceObservationId = s(b.sourceObservationId) ?? null;

  // Copying from production: the observation's (or trace's) input becomes the
  // item input, and its output the expected output, unless given explicitly.
  if (sourceObservationId) {
    const row = await c.env.DB.prepare("SELECT * FROM observations WHERE id = ? AND project_id = ?").bind(sourceObservationId, projectOf(c)).first<Row>();
    if (!row) throw new NotFound(`observation "${sourceObservationId}" not found`);
    const o = rowToObservation(row);
    input ??= o.input;
    expected ??= o.output;
  } else if (sourceTraceId) {
    const t = await getTrace(c.env, projectOf(c), sourceTraceId);
    if (!t) throw new NotFound(`trace "${sourceTraceId}" not found`);
    input ??= t.input;
    expected ??= t.output;
  }
  if (input === undefined || input === null) throw new ValidationError("input is required (or a source with input)");

  // Langfuse createDatasetItem semantics: an id that already exists in this
  // dataset is updated in place (status kept unless given). Ids are unique per
  // project, so another project's item with the same id is never seen.
  const id = s(b.id) ?? crypto.randomUUID();
  const projectId = projectOf(c);
  const existing = s(b.id)
    ? await c.env.DB.prepare("SELECT dataset_id, status FROM eval_dataset_items WHERE id = ? AND project_id = ?").bind(id, projectId).first<Row>()
    : null;
  if (existing && existing.dataset_id !== ds.id) {
    return c.json({ error: `item "${id}" already belongs to another dataset in this project` }, 409);
  }
  let status = existing ? String(existing.status) : "ACTIVE";
  if (b.status !== undefined) {
    status = String(b.status).toUpperCase();
    if (status !== "ACTIVE" && status !== "ARCHIVED") throw new ValidationError("status must be ACTIVE or ARCHIVED");
  }
  const ts = now();
  const traceId = sourceTraceId ?? (sourceObservationId ? await traceOfObservation(c.env, projectId, sourceObservationId) : null);
  await c.env.DB.prepare(
    `INSERT INTO eval_dataset_items (id, project_id, dataset_id, input, expected_output, metadata, source_trace_id, source_observation_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, id) DO UPDATE SET
       input = excluded.input, expected_output = excluded.expected_output, metadata = excluded.metadata,
       source_trace_id = excluded.source_trace_id, source_observation_id = excluded.source_observation_id,
       status = excluded.status, updated_at = excluded.updated_at
     WHERE eval_dataset_items.dataset_id = excluded.dataset_id`,
  ).bind(id, projectId, ds.id, toJson(input), toJson(expected), JSON.stringify(b.metadata ?? {}),
    traceId, sourceObservationId, status, ts, ts).run();
  await c.env.DB.prepare("UPDATE eval_datasets SET updated_at = ? WHERE id = ?").bind(ts, ds.id).run();
  return c.json({ id }, existing ? 200 : 201);
});

async function traceOfObservation(env: Env, projectId: string, observationId: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT trace_id FROM observations WHERE id = ? AND project_id = ?").bind(observationId, projectId).first<Row>();
  return (r?.trace_id as string | undefined) ?? null;
}

evalApi.patch("/eval-datasets/:name/items/:id", async (c) => {
  const ds = await datasetByName(c.env, projectOf(c), c.req.param("name"));
  const b = await c.req.json<Row>();
  const item = await c.env.DB.prepare("SELECT * FROM eval_dataset_items WHERE id = ? AND dataset_id = ?")
    .bind(c.req.param("id"), ds.id).first<Row>();
  if (!item) throw new NotFound("item not found");
  const status = b.status === undefined ? item.status : String(b.status).toUpperCase();
  if (status !== "ACTIVE" && status !== "ARCHIVED") throw new ValidationError("status must be ACTIVE or ARCHIVED");
  const ts = now();
  await c.env.DB.prepare(
    "UPDATE eval_dataset_items SET input = ?, expected_output = ?, metadata = ?, status = ?, updated_at = ? WHERE id = ? AND dataset_id = ?",
  ).bind(
    b.input === undefined ? item.input : toJson(b.input),
    b.expectedOutput === undefined ? item.expected_output : toJson(b.expectedOutput),
    b.metadata === undefined ? item.metadata : JSON.stringify(b.metadata),
    status, ts, item.id, ds.id,
  ).run();
  return c.json({ id: item.id, status });
});

/** Canonical JSON (sorted keys) so the same items always hash the same. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Row)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

evalApi.post("/eval-datasets/:name/freeze", async (c) => {
  const ds = await datasetByName(c.env, projectOf(c), c.req.param("name"));
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM eval_dataset_items WHERE dataset_id = ? AND status = 'ACTIVE' ORDER BY id ASC",
  ).bind(ds.id).all<Row>();
  if (results.length === 0) throw new ValidationError("dataset has no active items");

  // Same item shape as the SDK's DatasetItem, so the gate can replay it.
  const items = results.map((r) => ({
    id: r.id,
    input: json(r.input),
    ...(r.expected_output != null ? { expected: json(r.expected_output) } : {}),
    metadata: {
      ...(json(r.metadata, {}) as Row),
      ...(r.source_trace_id ? { source_trace_id: r.source_trace_id } : {}),
      ...(r.source_observation_id ? { source_observation_id: r.source_observation_id } : {}),
    },
  }));
  const contentHash = await sha256(canonicalJson(items));
  const existing = await c.env.DB.prepare("SELECT id FROM datasets WHERE content_hash = ?").bind(contentHash).first<Row>();
  if (existing) return c.json({ id: existing.id, contentHash, itemCount: items.length, reused: true });

  const id = crypto.randomUUID();
  const frozenAt = now();
  await c.env.DB.prepare(
    `INSERT INTO datasets (id, name, description, source_kind, source_ref, content_hash, item_count, frozen_at, items)
     VALUES (?, ?, ?, 'prod', ?, ?, ?, ?, ?)`,
  ).bind(id, ds.name, ds.description, `eval-dataset:${ds.name}`, contentHash, items.length, frozenAt, JSON.stringify(items)).run();
  return c.json({ id, contentHash, itemCount: items.length, reused: false }, 201);
});

// --- score configs -------------------------------------------------------------

function rowToConfig(r: Row) {
  return {
    id: r.id, name: r.name, dataType: r.data_type, minValue: r.min_value ?? null, maxValue: r.max_value ?? null,
    categories: json(r.categories), description: r.description, archived: Number(r.archived) === 1,
  };
}

evalApi.get("/score-configs", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM score_configs WHERE project_id = ? ORDER BY name").bind(projectOf(c)).all<Row>();
  return c.json({ configs: results.map(rowToConfig) });
});

evalApi.post("/score-configs", async (c) => {
  const b = await c.req.json<Row>();
  const name = requireStr(b.name, "name");
  const dataType = String(b.dataType ?? "").toUpperCase();
  // Same set as Langfuse's ScoreConfigDataType: CORRECTION is not a config type.
  if (!["NUMERIC", "BOOLEAN", "CATEGORICAL", "TEXT"].includes(dataType)) throw new ValidationError("dataType must be NUMERIC, BOOLEAN, CATEGORICAL or TEXT");
  const categories = Array.isArray(b.categories) ? b.categories.map(String) : null;
  if (dataType === "CATEGORICAL" && (!categories || categories.length === 0)) throw new ValidationError("CATEGORICAL config needs categories");
  const min = b.minValue == null ? null : Number(b.minValue);
  const max = b.maxValue == null ? null : Number(b.maxValue);
  if (min !== null && max !== null && min > max) throw new ValidationError("minValue must be <= maxValue");
  const id = crypto.randomUUID();
  await c.env.DB.prepare(
    "INSERT INTO score_configs (id, project_id, name, data_type, min_value, max_value, categories, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(id, projectOf(c), name, dataType, min, max, categories ? JSON.stringify(categories) : null, s(b.description) ?? "").run();
  return c.json({ id }, 201);
});

evalApi.patch("/score-configs/:id", async (c) => {
  const b = await c.req.json<Row>();
  if (typeof b.archived !== "boolean") throw new ValidationError("archived (boolean) is required");
  const r = await c.env.DB.prepare("UPDATE score_configs SET archived = ? WHERE id = ? AND project_id = ?")
    .bind(b.archived ? 1 : 0, c.req.param("id"), projectOf(c)).run();
  if (!Number(r.meta?.changes ?? 0)) throw new NotFound("score config not found");
  return c.json({ id: c.req.param("id"), archived: b.archived });
});

// --- annotation queues -----------------------------------------------------------

async function queueById(env: Env, projectId: string, id: string): Promise<Row> {
  const q = await env.DB.prepare("SELECT * FROM annotation_queues WHERE id = ? AND project_id = ?").bind(id, projectId).first<Row>();
  if (!q) throw new NotFound("queue not found");
  return q;
}

evalApi.get("/annotation-queues", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT q.*,
       (SELECT COUNT(*) FROM annotation_queue_items i WHERE i.queue_id = q.id AND i.status = 'PENDING') AS pending,
       (SELECT COUNT(*) FROM annotation_queue_items i WHERE i.queue_id = q.id AND i.status = 'COMPLETED') AS completed
     FROM annotation_queues q WHERE q.project_id = ? ORDER BY q.created_at DESC`,
  ).bind(projectOf(c)).all<Row>();
  return c.json({
    queues: results.map((r) => ({
      id: r.id, name: r.name, description: r.description, scoreConfigIds: json(r.score_config_ids, []),
      pending: r.pending, completed: r.completed, createdAt: r.created_at,
    })),
  });
});

evalApi.post("/annotation-queues", async (c) => {
  const b = await c.req.json<Row>();
  const name = requireStr(b.name, "name");
  const configIds = Array.isArray(b.scoreConfigIds) ? b.scoreConfigIds.map(String) : [];
  if (configIds.length === 0) throw new ValidationError("scoreConfigIds must list at least one score config");
  for (const id of configIds) {
    const cfg = await c.env.DB.prepare("SELECT id FROM score_configs WHERE id = ? AND project_id = ?").bind(id, projectOf(c)).first();
    if (!cfg) throw new ValidationError(`score config "${id}" not found`);
  }
  const id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO annotation_queues (id, project_id, name, description, score_config_ids) VALUES (?, ?, ?, ?, ?)")
    .bind(id, projectOf(c), name, s(b.description) ?? "", JSON.stringify(configIds)).run();
  return c.json({ id }, 201);
});

evalApi.get("/annotation-queues/:id", async (c) => {
  const q = await queueById(c.env, projectOf(c), c.req.param("id"));
  const ids = json(q.score_config_ids, []) as string[];
  const configs = [];
  for (const id of ids) {
    const r = await c.env.DB.prepare("SELECT * FROM score_configs WHERE id = ? AND project_id = ?").bind(id, q.project_id).first<Row>();
    if (r) configs.push(rowToConfig(r));
  }
  return c.json({ id: q.id, name: q.name, description: q.description, scoreConfigs: configs, createdAt: q.created_at });
});

const OBJECT_TYPES = ["TRACE", "OBSERVATION", "SESSION"] as const;

evalApi.post("/annotation-queues/:id/items", async (c) => {
  const q = await queueById(c.env, projectOf(c), c.req.param("id"));
  const b = await c.req.json<Row>();
  const list = (Array.isArray(b.items) ? b.items : [b]) as Row[];
  // Validate every item before inserting any, so a bad item leaves the queue unchanged.
  const rows: Array<{ objectType: string; objectId: string; traceId: string | null }> = [];
  for (const it of list) {
    const objectType = String(it.objectType ?? "").toUpperCase();
    if (!(OBJECT_TYPES as readonly string[]).includes(objectType)) throw new ValidationError("objectType must be TRACE, OBSERVATION or SESSION");
    const objectId = requireStr(it.objectId, "objectId");
    let traceId: string | null = null;
    if (objectType === "TRACE") {
      const t = await c.env.DB.prepare("SELECT id FROM traces WHERE id = ? AND project_id = ?").bind(objectId, projectOf(c)).first();
      if (!t) throw new NotFound(`trace "${objectId}" not found`);
      traceId = objectId;
    } else if (objectType === "OBSERVATION") {
      traceId = await traceOfObservation(c.env, projectOf(c), objectId);
      if (!traceId) throw new NotFound(`observation "${objectId}" not found`);
    } else {
      const t = await c.env.DB.prepare("SELECT 1 FROM traces WHERE session_id = ? AND project_id = ? LIMIT 1").bind(objectId, projectOf(c)).first();
      if (!t) throw new NotFound(`session "${objectId}" not found`);
    }
    rows.push({ objectType, objectId, traceId });
  }
  const insert = c.env.DB.prepare(
    `INSERT OR IGNORE INTO annotation_queue_items (id, queue_id, object_type, object_id, trace_id) VALUES (?, ?, ?, ?, ?)`,
  );
  const results = rows.length
    ? await c.env.DB.batch(rows.map((r) => insert.bind(crypto.randomUUID(), q.id, r.objectType, r.objectId, r.traceId)))
    : [];
  const added = results.reduce((sum, r) => sum + Number(r.meta?.changes ?? 0), 0);
  return c.json({ added }, 201);
});

function rowToQueueItem(r: Row) {
  return {
    id: r.id, queueId: r.queue_id, objectType: r.object_type, objectId: r.object_id, traceId: r.trace_id ?? null,
    status: r.status, assignedTo: r.assigned_to ?? null, completedBy: r.completed_by ?? null,
    completedAt: r.completed_at ?? null, createdAt: r.created_at,
  };
}

evalApi.get("/annotation-queues/:id/items", async (c) => {
  const q = await queueById(c.env, projectOf(c), c.req.param("id"));
  const status = c.req.query("status");
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM annotation_queue_items WHERE queue_id = ? ${status ? "AND status = ?" : ""} ORDER BY created_at ASC LIMIT 500`,
  ).bind(...(status ? [q.id, status.toUpperCase()] : [q.id])).all<Row>();
  return c.json({ items: results.map(rowToQueueItem) });
});

/** Claim the next pending item: items already assigned to this user first, then unassigned ones. */
evalApi.post("/annotation-queues/:id/next", async (c) => {
  const q = await queueById(c.env, projectOf(c), c.req.param("id"));
  const b = await c.req.json<Row>().catch(() => ({} as Row));
  const user = s(b.user) ?? "anonymous";
  const row = await c.env.DB.prepare(
    `SELECT * FROM annotation_queue_items
     WHERE queue_id = ? AND status = 'PENDING' AND (assigned_to IS NULL OR assigned_to = ?)
     ORDER BY CASE WHEN assigned_to = ? THEN 0 ELSE 1 END, created_at ASC LIMIT 1`,
  ).bind(q.id, user, user).first<Row>();
  if (!row) return c.json({ item: null });
  await c.env.DB.prepare("UPDATE annotation_queue_items SET assigned_to = ? WHERE id = ?").bind(user, row.id).run();
  return c.json({ item: rowToQueueItem({ ...row, assigned_to: user }) });
});

evalApi.post("/annotation-queues/:id/items/:itemId/complete", async (c) => {
  const q = await queueById(c.env, projectOf(c), c.req.param("id"));
  const item = await c.env.DB.prepare("SELECT * FROM annotation_queue_items WHERE id = ? AND queue_id = ?")
    .bind(c.req.param("itemId"), q.id).first<Row>();
  if (!item) throw new NotFound("item not found");
  if (item.status === "COMPLETED") throw new ValidationError("item already completed");
  const b = await c.req.json<Row>();
  const author = s(b.author) ?? (item.assigned_to as string | null) ?? "anonymous";
  const scores = Array.isArray(b.scores) ? (b.scores as Row[]) : [];
  const allowed = new Set(json(q.score_config_ids, []) as string[]);

  const target =
    item.object_type === "SESSION" ? { sessionId: item.object_id as string }
      : item.object_type === "OBSERVATION" ? { traceId: item.trace_id as string, observationId: item.object_id as string }
        : { traceId: item.object_id as string };

  // Validate every score before writing any, so a bad one doesn't leave a half-annotated item.
  const inputs = [];
  for (const sc of scores) {
    const configId = requireStr(sc.configId, "scores[].configId");
    if (!allowed.has(configId)) throw new ValidationError(`score config "${configId}" is not part of this queue`);
    const cfg = await c.env.DB.prepare("SELECT name, data_type FROM score_configs WHERE id = ? AND project_id = ?").bind(configId, q.project_id).first<Row>();
    if (!cfg) throw new ValidationError(`score config "${configId}" not found`);
    inputs.push({
      ...toScoreInput({ ...sc, name: cfg.name, dataType: cfg.data_type }),
      ...target, configId, queueId: q.id as string, source: "ANNOTATION" as const, author,
    });
  }
  const projectId = String(q.project_id);
  for (const input of inputs) await normalizeScore(c.env, projectId, input);
  const ids: string[] = [];
  for (const input of inputs) ids.push(await insertScore(c.env, projectId, input));
  await c.env.DB.prepare(
    "UPDATE annotation_queue_items SET status = 'COMPLETED', completed_by = ?, completed_at = ? WHERE id = ?",
  ).bind(author, now(), item.id).run();
  return c.json({ scoreIds: ids });
});

evalApi.delete("/annotation-queues/:id/items/:itemId", async (c) => {
  const q = await queueById(c.env, projectOf(c), c.req.param("id"));
  const r = await c.env.DB.prepare("DELETE FROM annotation_queue_items WHERE id = ? AND queue_id = ?").bind(c.req.param("itemId"), q.id).run();
  if (!Number(r.meta?.changes ?? 0)) throw new NotFound("item not found");
  return c.body(null, 204);
});

// --- online evaluators -----------------------------------------------------------

async function evaluatorById(env: Env, projectId: string, id: string): Promise<Row> {
  const row = await env.DB.prepare("SELECT * FROM evaluators WHERE id = ? AND project_id = ?").bind(id, projectId).first<Row>();
  if (!row) throw new NotFound("evaluator not found");
  return row;
}

function parseEvaluatorBody(b: Row, partial: boolean) {
  const out: Row = {};
  if (!partial || b.name !== undefined) out.name = requireStr(b.name, "name");
  if (!partial || b.prompt !== undefined) {
    const prompt = requireStr(b.prompt, "prompt");
    if (!/\{\{\s*(input|output)\s*\}\}/.test(prompt)) throw new ValidationError("prompt must reference {{input}} or {{output}}");
    out.prompt = prompt;
  }
  if (!partial || b.scoreName !== undefined) out.score_name = requireStr(b.scoreName, "scoreName");
  if (b.scoreDataType !== undefined || !partial) {
    const t = String(b.scoreDataType ?? "NUMERIC").toUpperCase();
    if (!(JUDGE_SCORE_TYPES as string[]).includes(t)) throw new ValidationError(`scoreDataType must be one of: ${JUDGE_SCORE_TYPES.join(", ")}`);
    out.score_data_type = t;
  }
  if (b.target !== undefined || !partial) {
    const t = String(b.target ?? "trace").toLowerCase();
    if (!(EVALUATOR_TARGETS as string[]).includes(t)) throw new ValidationError(`target must be one of: ${EVALUATOR_TARGETS.join(", ")}`);
    out.target = t;
  }
  if (b.samplingRate !== undefined) {
    const r = Number(b.samplingRate);
    if (!(r >= 0 && r <= 1)) throw new ValidationError("samplingRate must be between 0 and 1");
    out.sampling_rate = r;
  }
  if (b.delaySeconds !== undefined) {
    const d = Number(b.delaySeconds);
    if (!(Number.isInteger(d) && d >= 0)) throw new ValidationError("delaySeconds must be a non-negative integer");
    out.delay_seconds = d;
  }
  if (b.maxPerRun !== undefined) {
    const m = Number(b.maxPerRun);
    if (!(Number.isInteger(m) && m >= 1 && m <= 500)) throw new ValidationError("maxPerRun must be an integer 1-500");
    out.max_per_run = m;
  }
  if (b.filter !== undefined) {
    const filterError = evaluatorFilterError(b.filter);
    if (filterError) throw new ValidationError(filterError);
    const f = b.filter as Row;
    if (f.observationType !== undefined && !(OBSERVATION_TYPES as string[]).includes(String(f.observationType))) {
      throw new ValidationError(`filter.observationType must be one of: ${OBSERVATION_TYPES.join(", ")}`);
    }
    out.filter = JSON.stringify(b.filter);
  }
  if (b.judgeModel !== undefined) out.judge_model = s(b.judgeModel) ?? null;
  if (b.judgeProvider !== undefined && b.judgeProvider !== null && typeof b.judgeProvider !== "string") {
    throw new ValidationError("judgeProvider must be the name of an LLM connection of this project, or null");
  }
  if (b.judgeProvider !== undefined) out.judge_provider = s(b.judgeProvider) ?? null;
  if (b.replyFormat !== undefined) {
    const f = String(b.replyFormat);
    if (!(REPLY_FORMATS as string[]).includes(f)) throw new ValidationError(`replyFormat must be one of: ${REPLY_FORMATS.join(", ")}`);
    out.reply_format = f;
  }
  if (b.enabled !== undefined) out.enabled = b.enabled ? 1 : 0;
  return out;
}

/**
 * `judgeProvider` must name an LLM connection of the caller's project (by
 * provider name or id; stored as the provider name), and the evaluator needs
 * a model: its judgeModel or the connection's first model.
 */
async function checkJudgeConnection(env: Env, projectId: string, fields: Row, current: Row | null): Promise<void> {
  const provider = fields.judge_provider !== undefined ? fields.judge_provider : current?.judge_provider ?? null;
  if (!provider) return;
  const row = await env.DB.prepare("SELECT * FROM llm_connections WHERE project_id = ? AND (id = ? OR provider = ?)")
    .bind(projectId, provider, provider).first<Row>();
  if (!row) throw new ValidationError(`judgeProvider: LLM connection "${String(provider)}" not found in this project`);
  if (fields.judge_provider !== undefined) fields.judge_provider = String(row.provider);
  const model = fields.judge_model !== undefined ? fields.judge_model : current?.judge_model ?? null;
  if (!model && modelsFor(row).length === 0) {
    throw new ValidationError(`judgeModel is required: LLM connection "${String(row.provider)}" lists no models`);
  }
}

evalApi.get("/evaluators", async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT e.*,
       (SELECT COUNT(*) FROM evaluator_jobs j WHERE j.evaluator_id = e.id AND j.status = 'COMPLETED') AS completed,
       (SELECT COUNT(*) FROM evaluator_jobs j WHERE j.evaluator_id = e.id AND j.status = 'ERROR') AS errors
     FROM evaluators e WHERE e.project_id = ? ORDER BY e.created_at DESC`,
  ).bind(projectOf(c)).all<Row>();
  return c.json({ evaluators: results.map((r) => ({ ...rowToEvaluator(r), completed: r.completed, errors: r.errors })) });
});

evalApi.post("/evaluators", async (c) => {
  const fields = parseEvaluatorBody(await c.req.json<Row>(), false);
  await checkJudgeConnection(c.env, projectOf(c), fields, null);
  const id = crypto.randomUUID();
  const cols = ["id", "project_id", ...Object.keys(fields)];
  await c.env.DB.prepare(`INSERT INTO evaluators (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
    .bind(id, projectOf(c), ...Object.values(fields)).run();
  return c.json({ id }, 201);
});

evalApi.patch("/evaluators/:id", async (c) => {
  const fields = parseEvaluatorBody(await c.req.json<Row>(), true);
  if (Object.keys(fields).length === 0) throw new ValidationError("nothing to update");
  if (fields.judge_provider !== undefined || fields.judge_model !== undefined) {
    await checkJudgeConnection(c.env, projectOf(c), fields, await evaluatorById(c.env, projectOf(c), c.req.param("id")));
  }
  const sets = Object.keys(fields).map((k) => `${k} = ?`).join(", ");
  const r = await c.env.DB.prepare(`UPDATE evaluators SET ${sets}, updated_at = ? WHERE id = ? AND project_id = ?`)
    .bind(...Object.values(fields), now(), c.req.param("id"), projectOf(c)).run();
  if (!Number(r.meta?.changes ?? 0)) throw new NotFound("evaluator not found");
  return c.json({ id: c.req.param("id") });
});

evalApi.delete("/evaluators/:id", async (c) => {
  const row = await evaluatorById(c.env, projectOf(c), c.req.param("id"));
  // Scores the evaluator already wrote stay; only its job log goes.
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM evaluator_jobs WHERE evaluator_id = ?").bind(row.id),
    c.env.DB.prepare("DELETE FROM evaluators WHERE id = ? AND project_id = ?").bind(row.id, row.project_id),
  ]);
  return c.body(null, 204);
});

evalApi.post("/evaluators/:id/run", async (c) => {
  const row = await evaluatorById(c.env, projectOf(c), c.req.param("id"));
  const b = await c.req.json<Row>().catch(() => ({} as Row));
  const since = isoOrUndefined(b.since, "since");
  const summary = await runEvaluatorWithJudge(c.env, rowToEvaluator(row), { since });
  return c.json(summary);
});

evalApi.get("/evaluators/:id/jobs", async (c) => {
  await evaluatorById(c.env, projectOf(c), c.req.param("id"));
  const status = c.req.query("status");
  const { results } = await c.env.DB.prepare(
    `SELECT * FROM evaluator_jobs WHERE evaluator_id = ? ${status ? "AND status = ?" : ""} ORDER BY created_at DESC LIMIT 200`,
  ).bind(...(status ? [c.req.param("id"), status.toUpperCase()] : [c.req.param("id")])).all<Row>();
  return c.json({
    jobs: results.map((r) => ({
      traceId: r.trace_id, observationId: r.observation_id || null, status: r.status, attempts: r.attempts, scoreId: r.score_id ?? null, error: r.error ?? null, createdAt: r.created_at,
    })),
  });
});
