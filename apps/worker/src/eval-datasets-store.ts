/**
 * Eval dataset storage shared by the native routes (eval-api.ts, `/v1/eval-datasets`)
 * and the Langfuse-compatible ones (dataset-runs.ts, `/api/public/...`).
 * Everything here is scoped to one project.
 */
import type { Env } from "./types.js";
import { s } from "./tracing-api.js";
import { ValidationError, getTrace, rowToObservation } from "./tracing-store.js";

export type Row = Record<string, unknown>;

export const json = (v: unknown, fallback: unknown = null) => {
  if (typeof v !== "string") return v ?? fallback;
  try { return JSON.parse(v); } catch { return v; }
};
export const toJson = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));

/** 404 from any dataset route. */
export class NotFound extends Error {}
/** 409 from any dataset route. */
export class Conflict extends Error {}

export function rowToItem(r: Row) {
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

export async function datasetByName(env: Env, projectId: string, name: string): Promise<Row> {
  const ds = await env.DB.prepare("SELECT * FROM eval_datasets WHERE project_id = ? AND name = ?").bind(projectId, name).first<Row>();
  if (!ds) throw new NotFound(`dataset "${name}" not found`);
  return ds;
}

export async function traceOfObservation(env: Env, projectId: string, observationId: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT trace_id FROM observations WHERE id = ? AND project_id = ?").bind(observationId, projectId).first<Row>();
  return (r?.trace_id as string | undefined) ?? null;
}

/**
 * Add an item to a dataset, or update it in place when `b.id` already exists
 * in this dataset (Langfuse createDatasetItem semantics). With a source trace
 * or observation and no explicit input / expected output, those are copied
 * from production. Ids are unique per project, so another project's item with
 * the same id is never seen; one in another dataset of this project is a 409.
 */
export async function upsertDatasetItem(env: Env, projectId: string, ds: Row, b: Row): Promise<{ id: string; created: boolean }> {
  let input = b.input;
  let expected = b.expectedOutput;
  const sourceTraceId = s(b.sourceTraceId) ?? null;
  const sourceObservationId = s(b.sourceObservationId) ?? null;

  if (sourceObservationId) {
    const row = await env.DB.prepare("SELECT * FROM observations WHERE id = ? AND project_id = ?").bind(sourceObservationId, projectId).first<Row>();
    if (!row) throw new NotFound(`observation "${sourceObservationId}" not found`);
    const o = rowToObservation(row);
    input ??= o.input;
    expected ??= o.output;
  } else if (sourceTraceId) {
    const t = await getTrace(env, projectId, sourceTraceId);
    if (!t) throw new NotFound(`trace "${sourceTraceId}" not found`);
    input ??= t.input;
    expected ??= t.output;
  }
  if (input === undefined || input === null) throw new ValidationError("input is required (or a source with input)");

  const id = s(b.id) ?? crypto.randomUUID();
  const existing = s(b.id)
    ? await env.DB.prepare("SELECT dataset_id, status FROM eval_dataset_items WHERE id = ? AND project_id = ?").bind(id, projectId).first<Row>()
    : null;
  if (existing && existing.dataset_id !== ds.id) {
    throw new Conflict(`item "${id}" already belongs to another dataset in this project`);
  }
  let status = existing ? String(existing.status) : "ACTIVE";
  if (b.status !== undefined) {
    status = String(b.status).toUpperCase();
    if (status !== "ACTIVE" && status !== "ARCHIVED") throw new ValidationError("status must be ACTIVE or ARCHIVED");
  }
  const ts = new Date().toISOString();
  const traceId = sourceTraceId ?? (sourceObservationId ? await traceOfObservation(env, projectId, sourceObservationId) : null);
  await env.DB.prepare(
    `INSERT INTO eval_dataset_items (id, project_id, dataset_id, input, expected_output, metadata, source_trace_id, source_observation_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, id) DO UPDATE SET
       input = excluded.input, expected_output = excluded.expected_output, metadata = excluded.metadata,
       source_trace_id = excluded.source_trace_id, source_observation_id = excluded.source_observation_id,
       status = excluded.status, updated_at = excluded.updated_at
     WHERE eval_dataset_items.dataset_id = excluded.dataset_id`,
  ).bind(id, projectId, ds.id, toJson(input), toJson(expected), JSON.stringify(b.metadata ?? {}),
    traceId, sourceObservationId, status, ts, ts).run();
  await env.DB.prepare("UPDATE eval_datasets SET updated_at = ? WHERE id = ?").bind(ts, ds.id).run();
  return { id, created: !existing };
}
