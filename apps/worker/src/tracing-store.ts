/**
 * Tracing store — traces, observations and scores in D1.
 *
 * Writes are idempotent upserts keyed by id: a later event for the same id
 * fills in or overrides the fields it carries and keeps the rest, so a span
 * can be created at start and updated at end (Langfuse ingestion semantics).
 */
import { scoreGuardrailObservation } from "./guardrail-scores.js";
import type { Env } from "./types.js";
import { inferCost } from "./pricing.js";

export type ObservationType =
  | "span"
  | "generation"
  | "event"
  | "tool"
  | "agent"
  | "retriever"
  | "guardrail"
  | "chain"
  | "embedding"
  | "evaluator";

export const OBSERVATION_TYPES: ReadonlyArray<ObservationType> = [
  "span", "generation", "event", "tool", "agent", "retriever", "guardrail", "chain", "embedding", "evaluator",
];

export type Level = "DEBUG" | "DEFAULT" | "WARNING" | "ERROR";
export const LEVELS: ReadonlyArray<Level> = ["DEBUG", "DEFAULT", "WARNING", "ERROR"];
export type ScoreDataType = "NUMERIC" | "CATEGORICAL" | "BOOLEAN" | "TEXT" | "CORRECTION";
export const SCORE_DATA_TYPES: ReadonlyArray<ScoreDataType> = ["NUMERIC", "CATEGORICAL", "BOOLEAN", "TEXT", "CORRECTION"];
/** TEXT scores hold 1–500 characters (Langfuse limit). */
export const TEXT_SCORE_MAX = 500;
export type ScoreSource = "API" | "EVAL" | "ANNOTATION";
export const SCORE_SOURCES: ReadonlyArray<ScoreSource> = ["API", "EVAL", "ANNOTATION"];

export interface TraceInput {
  id: string;
  name?: string | null;
  userId?: string | null;
  sessionId?: string | null;
  tags?: string[] | null;
  metadata?: Record<string, unknown> | null;
  input?: unknown;
  output?: unknown;
  release?: string | null;
  version?: string | null;
  environment?: string | null;
  timestamp?: string | null;
}

export interface ObservationInput {
  id: string;
  traceId: string;
  parentObservationId?: string | null;
  type?: ObservationType | null;
  name?: string | null;
  startTime?: string | null;
  endTime?: string | null;
  completionStartTime?: string | null;
  model?: string | null;
  modelParameters?: Record<string, unknown> | null;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown> | null;
  level?: Level | null;
  statusMessage?: string | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  costUsd?: number | null;
  /** Langfuse-style usage buckets (see usage.ts); tokensIn/tokensOut are derived when absent. */
  usageDetails?: Record<string, number> | null;
  costDetails?: Record<string, number> | null;
  promptName?: string | null;
  promptVersion?: number | null;
  environment?: string | null;
}

export interface ScoreInput {
  id?: string | null;
  traceId?: string | null;
  observationId?: string | null;
  sessionId?: string | null;
  name: string;
  value?: number | string | boolean | null;
  dataType?: ScoreDataType | null;
  source?: ScoreSource | null;
  comment?: string | null;
  author?: string | null;
  metadata?: Record<string, unknown> | null;
  timestamp?: string | null;
  /** Validate against this score config (range / categories / type). */
  configId?: string | null;
  queueId?: string | null;
}

type Row = Record<string, unknown>;

const nowIso = () => new Date().toISOString();

/** Serialize a payload for a JSON column; undefined means "not provided". */
function toJson(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  return JSON.stringify(v);
}

function parseJson(v: unknown, fallback: unknown = null): unknown {
  if (typeof v !== "string") return v ?? fallback;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Pick `next` unless it is undefined (not provided), else keep `prev`. */
// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** An id that already belongs to another project: the write is refused, nothing moves. */
export class ProjectConflictError extends Error {
  constructor(kind: string, id: string) {
    super(`${kind} "${id}" belongs to another project`);
  }
}

function assertOwner(prev: Row | null | undefined, projectId: string, kind: string, id: string): void {
  if (prev && prev.project_id !== undefined && prev.project_id !== projectId) throw new ProjectConflictError(kind, id);
}

/**
 * One atomic upsert: insert the row, or on conflict update only the columns this
 * event carries. Merging in SQL (not read-then-replace in code) keeps concurrent
 * events for the same id from overwriting each other: the Langfuse SDKs send a
 * trace's create and its later update in separate, parallel batches.
 */
function prepareUpsert(
  env: Env,
  table: "traces" | "observations",
  insert: Record<string, unknown>,
  update: string[],
  guard = "1",
  params: unknown[] = [],
): D1PreparedStatement {
  const cols = Object.keys(insert);
  const sql = `INSERT INTO ${table} (${cols.join(", ")}) SELECT ${cols.map(() => "?").join(", ")} WHERE ${guard}
     ON CONFLICT(id) DO UPDATE SET ${[...update, "updated_at = excluded.updated_at"].join(", ")}
     WHERE ${table}.project_id = excluded.project_id`;
  return env.DB.prepare(sql).bind(...cols.map((c) => insert[c] ?? null), ...params);
}

/** `col = excluded.col` for each column whose value the event provided. */
function provided(pairs: Array<[string, unknown]>): string[] {
  return pairs.filter(([, v]) => v !== undefined).map(([c]) => `${c} = excluded.${c}`);
}

const mergeJson = (table: string, col: string) => `${col} = json_patch(COALESCE(${table}.${col}, '{}'), excluded.${col})`;

export async function upsertTrace(env: Env, projectId: string, t: TraceInput): Promise<void> {
  const result = await prepareTrace(env, projectId, t).run();
  if (!result.meta.changes) throw new ProjectConflictError("trace", t.id);
}

function prepareTrace(env: Env, projectId: string, t: TraceInput) {
  const ts = nowIso();
  const values: Array<[string, unknown]> = [
    ["name", t.name], ["user_id", t.userId], ["session_id", t.sessionId], ["input", toJson(t.input)],
    ["output", toJson(t.output)], ["release", t.release], ["version", t.version],
    ["environment", t.environment ?? undefined],
  ];
  const update = provided(values);
  if (t.tags) {
    // Union, keeping the existing order and appending new tags.
    update.push(`tags = (SELECT json_group_array(value) FROM (
        SELECT value, MIN(g * 1000000 + k) AS o FROM (
          SELECT value, 0 AS g, CAST(key AS INTEGER) AS k FROM json_each(traces.tags)
          UNION ALL SELECT value, 1, CAST(key AS INTEGER) FROM json_each(excluded.tags))
        GROUP BY value ORDER BY o))`);
  }
  if (t.metadata) update.push(mergeJson("traces", "metadata"));
  if (t.timestamp) {
    update.push("timestamp = CASE WHEN excluded.timestamp < traces.timestamp THEN excluded.timestamp ELSE traces.timestamp END");
  }
  return prepareUpsert(env, "traces", {
    id: t.id,
    ...Object.fromEntries(values.map(([c, v]) => [c, v ?? null])),
    tags: JSON.stringify([...new Set(t.tags ?? [])]),
    metadata: JSON.stringify(t.metadata ?? {}),
    environment: t.environment ?? "default",
    timestamp: t.timestamp ?? ts,
    created_at: ts,
    updated_at: ts,
    project_id: projectId,
  }, update);
}

/** Make sure a trace row exists for an observation or score that references it. */
export async function ensureTrace(env: Env, projectId: string, traceId: string, timestamp?: string | null): Promise<void> {
  const prev = await env.DB.prepare("SELECT project_id FROM traces WHERE id = ?").bind(traceId).first<Row>();
  assertOwner(prev, projectId, "trace", traceId);
  if (prev) return;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO traces (id, timestamp, project_id) VALUES (?, ?, ?)`,
  )
    .bind(traceId, timestamp ?? nowIso(), projectId)
    .run();
}

export async function upsertObservation(env: Env, projectId: string, o: ObservationInput): Promise<void> {
  const stmt = prepareObservation(env, projectId, o);
  await ensureTrace(env, projectId, o.traceId, o.startTime);
  const result = await stmt.run();
  if (!result.meta.changes) throw new ProjectConflictError("observation", o.id);
  const row = await mergedObservation(env, projectId, o.id).first<Row>();
  if (row) await finishObservation(env, projectId, o, row);
}

function prepareObservation(env: Env, projectId: string, o: ObservationInput) {
  if (o.level != null && !LEVELS.includes(o.level)) {
    throw new ValidationError(`level must be one of: ${LEVELS.join(", ")}`);
  }
  const ts = nowIso();

  const values: Array<[string, unknown]> = [
    ["trace_id", o.traceId], ["parent_observation_id", o.parentObservationId], ["type", o.type ?? undefined],
    ["name", o.name], ["start_time", o.startTime ?? undefined], ["end_time", o.endTime],
    ["completion_start_time", o.completionStartTime], ["model", o.model],
    ["model_parameters", toJson(o.modelParameters)], ["input", toJson(o.input)], ["output", toJson(o.output)],
    ["level", o.level ?? undefined], ["status_message", o.statusMessage], ["tokens_in", o.tokensIn],
    ["tokens_out", o.tokensOut], ["cost_usd", o.costUsd], ["usage_details", toJson(o.usageDetails)],
    ["cost_details", toJson(o.costDetails)], ["prompt_name", o.promptName], ["prompt_version", o.promptVersion],
    ["environment", o.environment ?? undefined],
  ];
  const update = provided(values);
  if (o.metadata) update.push(mergeJson("observations", "metadata"));
  return prepareUpsert(env, "observations", {
    id: o.id,
    ...Object.fromEntries(values.map(([c, v]) => [c, v ?? null])),
    type: o.type ?? "span",
    start_time: o.startTime ?? ts,
    level: o.level ?? "DEFAULT",
    environment: o.environment ?? "default",
    metadata: JSON.stringify(o.metadata ?? {}),
    created_at: ts,
    updated_at: ts,
    project_id: projectId,
  }, update, "EXISTS (SELECT 1 FROM traces WHERE id = ? AND project_id = ?)", [o.traceId, projectId]);
}

function mergedObservation(env: Env, projectId: string, id: string) {
  return env.DB.prepare(`SELECT id, trace_id, type, model, tokens_in, tokens_out, usage_details,
    start_time, cost_usd, cost_details, name, level,
    CASE WHEN type = 'guardrail' THEN output END AS output,
    CASE WHEN type = 'guardrail' THEN metadata END AS metadata
    FROM observations WHERE id = ? AND project_id = ?`).bind(id, projectId);
}

async function finishObservation(env: Env, projectId: string, o: ObservationInput, row: Row) {
  const usageChanged = o.model !== undefined || o.tokensIn !== undefined || o.tokensOut !== undefined || o.usageDetails !== undefined;
  if (o.costUsd == null && row.model && (row.cost_usd === null || usageChanged)) {
    await inferAndStoreCost(env, projectId, row, o.costDetails !== undefined);
  }

  if (row.type === "guardrail") {
    await scoreGuardrailObservation(env, projectId, {
      id: o.id,
      traceId: row.trace_id as string,
      name: (row.name as string | null) ?? null,
      output: (row.output as string | null) ?? null,
      metadata: parseJson(row.metadata, {}) as Record<string, unknown>,
      level: (row.level as string | null) ?? null,
    });
  }
}

/**
 * Price the merged usage (each bucket separately). Compare-and-set on the usage
 * columns so a concurrent update that changed them is not priced with stale data.
 */
async function inferAndStoreCost(env: Env, projectId: string, row: Row, keepCostDetails: boolean): Promise<void> {
  const details = parseJson(row.usage_details as string | null) as Record<string, number> | null;
  const tokensIn = (row.tokens_in as number | null) ?? null;
  const tokensOut = (row.tokens_out as number | null) ?? null;
  const startTime = row.start_time as string;
  const inferred = await inferCost(env, row.model as string, { tokensIn, tokensOut, details }, startTime, projectId);
  if (!inferred) return;
  const costDetails = keepCostDetails && row.cost_details !== null ? row.cost_details : JSON.stringify(inferred.details);
  await env.DB.prepare(
    `UPDATE observations SET cost_usd = ?, cost_details = ?
     WHERE id = ? AND project_id = ? AND model IS ? AND tokens_in IS ? AND tokens_out IS ? AND usage_details IS ?
       AND cost_usd IS ? AND cost_details IS ?`,
  ).bind(inferred.total, costDetails, row.id, projectId, row.model, tokensIn, tokensOut,
    row.usage_details ?? null, row.cost_usd ?? null, row.cost_details ?? null).run();
}

/**
 * Validate a score and resolve its stored value and type, including the
 * score-config checks. No writes, so callers can validate a batch first.
 */
export async function normalizeScore(
  env: Env,
  projectId: string,
  s: ScoreInput,
): Promise<{ value: number | null; stringValue: string | null; dataType: ScoreDataType }> {
  if (!s.traceId && !s.sessionId) {
    throw new ValidationError("score needs traceId or sessionId");
  }
  if (s.source != null && !SCORE_SOURCES.includes(s.source)) {
    throw new ValidationError(`source must be one of: ${SCORE_SOURCES.join(", ")}`);
  }
  let value: number | null = null;
  let stringValue: string | null = null;
  // With a config, an omitted dataType comes from the config (as in Langfuse).
  const cfg = s.configId
    ? await env.DB.prepare("SELECT * FROM score_configs WHERE id = ? AND project_id = ?").bind(s.configId, projectId).first<Row>()
    : null;
  if (s.configId && !cfg) throw new ValidationError(`score config "${s.configId}" not found`);
  const declared = s.dataType ?? (cfg ? (cfg.data_type as ScoreDataType) : undefined);
  let dataType: ScoreDataType = declared ?? "NUMERIC";

  if (!SCORE_DATA_TYPES.includes(dataType)) {
    throw new ValidationError(`dataType must be one of: ${SCORE_DATA_TYPES.join(", ")}`);
  }
  if (typeof s.value === "boolean") {
    value = s.value ? 1 : 0;
    dataType = declared ?? "BOOLEAN";
  } else if (typeof s.value === "string") {
    stringValue = s.value;
    dataType = declared ?? "CATEGORICAL";
  } else if (typeof s.value === "number") {
    value = s.value;
  }
  if (dataType === "TEXT") {
    if (stringValue === null || stringValue.length < 1 || stringValue.length > TEXT_SCORE_MAX) {
      throw new ValidationError(`TEXT score needs a string value of 1-${TEXT_SCORE_MAX} characters`);
    }
  }
  if (dataType === "CORRECTION") {
    if (stringValue === null) throw new ValidationError("CORRECTION score needs the corrected output as value");
    if (!s.traceId) throw new ValidationError("CORRECTION score needs traceId (and observationId for an observation)");
  }
  if (dataType === "NUMERIC" && value === null) {
    throw new ValidationError("NUMERIC score needs a numeric value");
  }
  if (dataType === "BOOLEAN" && value !== 0 && value !== 1) {
    throw new ValidationError("BOOLEAN score value must be true/false or 0/1");
  }
  if (dataType === "CATEGORICAL" && stringValue === null) {
    throw new ValidationError("CATEGORICAL score needs a string value");
  }

  if (cfg) {
    if (cfg.archived) throw new ValidationError(`score config "${cfg.name}" is archived`);
    // Langfuse: "Score Name: Must equal the config's name".
    if (cfg.name !== s.name) throw new ValidationError(`score name "${s.name}" does not match score config name "${cfg.name}"`);
    if (cfg.data_type !== dataType) throw new ValidationError(`score config "${cfg.name}" expects ${cfg.data_type}, got ${dataType}`);
    if (dataType === "NUMERIC") {
      if (cfg.min_value != null && (value as number) < Number(cfg.min_value)) throw new ValidationError(`value below min ${cfg.min_value}`);
      if (cfg.max_value != null && (value as number) > Number(cfg.max_value)) throw new ValidationError(`value above max ${cfg.max_value}`);
    }
    if (dataType === "CATEGORICAL") {
      const cats = parseJson(cfg.categories, []) as string[];
      if (cats.length && !cats.includes(stringValue as string)) throw new ValidationError(`value must be one of: ${cats.join(", ")}`);
    }
  }
  return { value, stringValue, dataType };
}

export async function insertScore(env: Env, projectId: string, s: ScoreInput): Promise<string> {
  const { value, stringValue, dataType } = await normalizeScore(env, projectId, s);
  let id = s.id ?? crypto.randomUUID();
  if (s.id) {
    const owner = await env.DB.prepare("SELECT project_id FROM scores WHERE id = ?").bind(s.id).first<Row>();
    assertOwner(owner, projectId, "score", s.id);
  }
  if (s.observationId) {
    const owner = await env.DB.prepare("SELECT project_id FROM observations WHERE id = ?").bind(s.observationId).first<Row>();
    assertOwner(owner, projectId, "observation", s.observationId);
  }
  if (dataType === "CORRECTION") {
    // One corrected output per trace / observation: a new one replaces the old.
    const prev = await env.DB.prepare(
      "SELECT id FROM scores WHERE data_type = 'CORRECTION' AND project_id = ? AND trace_id = ? AND COALESCE(observation_id, '') = ?",
    ).bind(projectId, s.traceId, s.observationId ?? "").first<{ id: string }>();
    if (prev && !s.id) id = prev.id;
    else if (prev && prev.id !== s.id) await env.DB.prepare("DELETE FROM scores WHERE id = ?").bind(prev.id).run();
  }
  const timestamp = s.timestamp ?? nowIso();
  if (s.traceId) await ensureTrace(env, projectId, s.traceId, timestamp);

  const result = await prepareScore(env, projectId, s, id, timestamp, { value, stringValue, dataType }).run();
  if (!result.meta.changes) throw new ProjectConflictError("score", id);
  return id;
}

function prepareScore(
  env: Env, projectId: string, s: ScoreInput, id: string, timestamp: string,
  { value, stringValue, dataType }: Awaited<ReturnType<typeof normalizeScore>>,
) {
  return env.DB.prepare(
    `INSERT OR REPLACE INTO scores
      (id, trace_id, observation_id, session_id, name, value, string_value, data_type,
       source, comment, author, metadata, timestamp, config_id, queue_id, project_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM scores WHERE id = ? AND project_id <> ?)
       AND (? IS NULL OR EXISTS (SELECT 1 FROM traces WHERE id = ? AND project_id = ?))
       AND NOT EXISTS (SELECT 1 FROM observations WHERE id = ? AND project_id <> ?)`,
  )
    .bind(
      id,
      s.traceId ?? null,
      s.observationId ?? null,
      s.sessionId ?? null,
      s.name,
      value,
      stringValue,
      dataType,
      s.source ?? "API",
      s.comment ?? null,
      s.author ?? null,
      JSON.stringify(s.metadata ?? {}),
      timestamp,
      s.configId ?? null,
      s.queueId ?? null,
      projectId,
      id, projectId, s.traceId ?? null, s.traceId ?? null, projectId, s.observationId ?? null, projectId,
    );
}

export type IngestionWrite =
  | { kind: "trace"; data: TraceInput }
  | { kind: "observation"; data: ObservationInput }
  | { kind: "score"; data: ScoreInput };

export async function writeEvent(env: Env, projectId: string, event: IngestionWrite): Promise<void> {
  if (event.kind === "trace") return upsertTrace(env, projectId, event.data);
  if (event.kind === "observation") return upsertObservation(env, projectId, event.data);
  await insertScore(env, projectId, event.data);
}

// Keep the SDK's events in a single D1 round trip. Ownership is checked by
// the writes themselves, including when a concurrent request creates the trace.
export async function writeIngestionBatch(env: Env, projectId: string, events: IngestionWrite[]) {
  const errors = new Map<number, unknown>();
  const statements: D1PreparedStatement[] = [];
  const pending: Array<{ index: number; position: number }> = [];
  const traces = new Set<string>();
  const ensure = (id: string, timestamp?: string | null) => {
    if (traces.has(id)) return;
    traces.add(id);
    statements.push(env.DB.prepare("INSERT OR IGNORE INTO traces (id, timestamp, project_id) VALUES (?, ?, ?)")
      .bind(id, timestamp ?? nowIso(), projectId));
  };
  const single = async (index: number) => {
    try {
      await writeEvent(env, projectId, events[index]);
    } catch (err) {
      errors.set(index, err);
    }
  };
  const flush = async () => {
    if (!pending.length) return;
    const writes = pending.splice(0);
    traces.clear();
    let results: D1Result<Row>[];
    try {
      results = await env.DB.batch<Row>(statements.splice(0));
    } catch {
      // A failed statement rolls back the batch. A lost response may also
      // mean the writes committed, so reuse the same IDs for individual retries.
      console.warn("[ingestion] D1 batch failed, retrying individual events", { count: writes.length });
      for (const { index } of writes) await single(index);
      return;
    }
    for (const { index, position } of writes) {
      const event = events[index];
      if (!results[position].meta.changes) {
        errors.set(index, new ProjectConflictError(event.kind, event.data.id ?? ""));
        continue;
      }
      if (event.kind === "observation") {
        const row = results[position + 1].results[0];
        if (row) {
          try {
            await finishObservation(env, projectId, event.data, row);
          } catch (err) {
            errors.set(index, err);
          }
        }
      }
    }
  };
  for (const [index, event] of events.entries()) {
    // Config validation and replacing a prior correction require reads.
    if (event.kind === "score" && (event.data.configId || event.data.dataType === "CORRECTION")) {
      await flush();
      await single(index);
      continue;
    }
    try {
      if (event.kind === "trace") {
        statements.push(prepareTrace(env, projectId, event.data));
        traces.add(event.data.id);
      } else if (event.kind === "observation") {
        const o = event.data;
        const stmt = prepareObservation(env, projectId, o);
        ensure(o.traceId, o.startTime);
        statements.push(stmt);
      } else {
        const s = { ...event.data, id: event.data.id ?? crypto.randomUUID() };
        const normalized = await normalizeScore(env, projectId, s);
        const timestamp = s.timestamp ?? nowIso();
        if (s.traceId) ensure(s.traceId, timestamp);
        events[index] = { kind: "score", data: s };
        statements.push(prepareScore(env, projectId, s, s.id, timestamp, normalized));
      }
      pending.push({ index, position: statements.length - 1 });
      if (event.kind === "observation") statements.push(mergedObservation(env, projectId, event.data.id));
    } catch (err) {
      errors.set(index, err);
    }
    if (pending.length >= 20) await flush();
  }
  await flush();
  return errors;
}

export class ValidationError extends Error {}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export function rowToTrace(r: Row): Record<string, unknown> {
  return {
    id: r.id,
    name: r.name ?? null,
    userId: r.user_id ?? null,
    sessionId: r.session_id ?? null,
    tags: parseJson(r.tags, []),
    metadata: parseJson(r.metadata, {}),
    input: parseJson(r.input),
    output: parseJson(r.output),
    release: r.release ?? null,
    version: r.version ?? null,
    environment: r.environment,
    timestamp: r.timestamp,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToObservation(r: Row): Record<string, unknown> {
  const start = r.start_time as string;
  const end = r.end_time as string | null;
  return {
    id: r.id,
    traceId: r.trace_id,
    parentObservationId: r.parent_observation_id ?? null,
    type: r.type,
    name: r.name ?? null,
    startTime: start,
    endTime: end ?? null,
    completionStartTime: r.completion_start_time ?? null,
    latencyMs: end ? Date.parse(end) - Date.parse(start) : null,
    model: r.model ?? null,
    modelParameters: parseJson(r.model_parameters),
    input: parseJson(r.input),
    output: parseJson(r.output),
    metadata: parseJson(r.metadata, {}),
    level: r.level,
    statusMessage: r.status_message ?? null,
    usage: {
      input: r.tokens_in ?? null,
      output: r.tokens_out ?? null,
      total:
        r.tokens_in == null && r.tokens_out == null
          ? null
          : Number(r.tokens_in ?? 0) + Number(r.tokens_out ?? 0),
    },
    usageDetails: parseJson(r.usage_details) ?? null,
    costDetails: parseJson(r.cost_details) ?? null,
    costUsd: r.cost_usd ?? null,
    promptName: r.prompt_name ?? null,
    promptVersion: r.prompt_version ?? null,
    environment: r.environment,
  };
}

export function rowToScore(r: Row): Record<string, unknown> {
  const dataType = r.data_type as ScoreDataType;
  return {
    id: r.id,
    traceId: r.trace_id ?? null,
    observationId: r.observation_id ?? null,
    sessionId: r.session_id ?? null,
    name: r.name,
    value: dataType === "CATEGORICAL" || dataType === "TEXT" || dataType === "CORRECTION" ? r.string_value : r.value,
    stringValue: r.string_value ?? (dataType === "BOOLEAN" && r.value != null ? (Number(r.value) === 1 ? "True" : "False") : null),
    dataType,
    source: r.source,
    comment: r.comment ?? null,
    author: r.author ?? null,
    metadata: parseJson(r.metadata, {}),
    configId: r.config_id ?? null,
    queueId: r.queue_id ?? null,
    timestamp: r.timestamp,
  };
}

export interface TraceFilter {
  userId?: string;
  sessionId?: string;
  name?: string;
  tags?: string[];
  environment?: string;
  since?: string;
  until?: string;
  /** Case-insensitive substring match on id, name, user id and session id. */
  search?: string;
  /** Also match trace and observation input, output and metadata (slower: no index). */
  searchContent?: boolean;
  limit?: number;
  offset?: number;
}

/** A LIKE pattern for `contains`, with %, _ and \ escaped (use with ESCAPE '\'). */
export function likeContains(s: string): string {
  return `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

/** Trace list with per-trace rollups (observation count, tokens, cost, latency). */
export async function listTraces(env: Env, projectId: string, f: TraceFilter): Promise<Record<string, unknown>[]> {
  const clauses: string[] = ["t.project_id = ?"];
  const params: unknown[] = [projectId];
  if (f.userId) { clauses.push("t.user_id = ?"); params.push(f.userId); }
  if (f.sessionId) { clauses.push("t.session_id = ?"); params.push(f.sessionId); }
  if (f.name) { clauses.push("t.name = ?"); params.push(f.name); }
  if (f.environment) { clauses.push("t.environment = ?"); params.push(f.environment); }
  if (f.since) { clauses.push("t.timestamp >= ?"); params.push(f.since); }
  if (f.until) { clauses.push("t.timestamp < ?"); params.push(f.until); }
  for (const tag of f.tags ?? []) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(t.tags) WHERE json_each.value = ?)");
    params.push(tag);
  }
  const search = f.search?.trim();
  if (search) {
    const p = likeContains(search);
    const ors = ["t.id", "t.name", "t.user_id", "t.session_id"].map((col) => `${col} LIKE ? ESCAPE '\\'`);
    params.push(p, p, p, p);
    if (f.searchContent) {
      ors.push(...["t.input", "t.output", "t.metadata"].map((col) => `${col} LIKE ? ESCAPE '\\'`));
      ors.push(`EXISTS (SELECT 1 FROM observations so WHERE so.trace_id = t.id AND (so.input LIKE ? ESCAPE '\\' OR so.output LIKE ? ESCAPE '\\' OR so.name LIKE ? ESCAPE '\\' OR so.status_message LIKE ? ESCAPE '\\' OR so.metadata LIKE ? ESCAPE '\\'))`);
      params.push(p, p, p, p, p, p, p, p);
    }
    clauses.push(`(${ors.join(" OR ")})`);
  }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);

  const { results } = await env.DB.prepare(
    `SELECT t.*,
       (SELECT COUNT(*) FROM observations o WHERE o.trace_id = t.id) AS observation_count,
       (SELECT SUM(o.tokens_in) FROM observations o WHERE o.trace_id = t.id) AS tokens_in,
       (SELECT SUM(o.tokens_out) FROM observations o WHERE o.trace_id = t.id) AS tokens_out,
       (SELECT SUM(o.cost_usd) FROM observations o WHERE o.trace_id = t.id) AS cost_usd,
       (SELECT MIN(o.start_time) FROM observations o WHERE o.trace_id = t.id) AS first_start,
       (SELECT MAX(o.end_time) FROM observations o WHERE o.trace_id = t.id) AS last_end,
       (SELECT COUNT(*) FROM observations o WHERE o.trace_id = t.id AND o.level = 'ERROR') AS error_count
     FROM traces t ${where}
     ORDER BY t.timestamp DESC
     LIMIT ? OFFSET ?`,
  )
    .bind(...params, limit, offset)
    .all<Row>();

  return results.map((r) => ({
    ...rowToTrace(r),
    observationCount: r.observation_count ?? 0,
    errorCount: r.error_count ?? 0,
    usage: { input: r.tokens_in ?? null, output: r.tokens_out ?? null },
    costUsd: r.cost_usd ?? null,
    latencyMs:
      r.first_start && r.last_end
        ? Date.parse(r.last_end as string) - Date.parse(r.first_start as string)
        : null,
  }));
}

export async function getTrace(env: Env, projectId: string, id: string): Promise<Record<string, unknown> | null> {
  const row = await env.DB.prepare("SELECT * FROM traces WHERE id = ? AND project_id = ?").bind(id, projectId).first<Row>();
  if (!row) return null;
  const [obs, scores] = await Promise.all([
    env.DB.prepare("SELECT * FROM observations WHERE trace_id = ? ORDER BY start_time ASC")
      .bind(id)
      .all<Row>(),
    env.DB.prepare("SELECT * FROM scores WHERE trace_id = ? ORDER BY timestamp ASC").bind(id).all<Row>(),
  ]);
  const observations = obs.results.map(rowToObservation);
  return {
    ...rowToTrace(row),
    observations,
    tree: buildTree(observations),
    scores: scores.results.map(rowToScore),
  };
}

type TreeNode = Record<string, unknown> & { children: TreeNode[] };

/** Nest observations under their parents; orphans (missing parent) become roots. */
export function buildTree(observations: ReadonlyArray<Record<string, unknown>>): TreeNode[] {
  const nodes = new Map<string, TreeNode>();
  for (const o of observations) nodes.set(o.id as string, { ...o, children: [] });
  const roots: TreeNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentObservationId ? nodes.get(node.parentObservationId as string) : undefined;
    if (parent && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

export async function listSessions(
  env: Env,
  projectId: string,
  f: { userId?: string; environment?: string; since?: string; limit?: number; offset?: number },
): Promise<Record<string, unknown>[]> {
  const clauses = ["project_id = ?", "session_id IS NOT NULL"];
  const params: unknown[] = [projectId];
  if (f.userId) { clauses.push("user_id = ?"); params.push(f.userId); }
  if (f.environment) { clauses.push("environment = ?"); params.push(f.environment); }
  if (f.since) { clauses.push("timestamp >= ?"); params.push(f.since); }
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const { results } = await env.DB.prepare(
    `SELECT session_id, COUNT(*) AS trace_count, MIN(timestamp) AS first_at, MAX(timestamp) AS last_at,
       json_group_array(DISTINCT user_id) AS user_ids
     FROM traces WHERE ${clauses.join(" AND ")}
     GROUP BY session_id ORDER BY last_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(...params, limit, Math.max(f.offset ?? 0, 0))
    .all<Row>();
  return results.map((r) => ({
    id: r.session_id,
    traceCount: r.trace_count,
    firstAt: r.first_at,
    lastAt: r.last_at,
    userIds: (parseJson(r.user_ids, []) as unknown[]).filter((u) => u !== null),
  }));
}

/** Users seen in traces, with rollups (Langfuse's Users page). */
export async function listUsers(
  env: Env,
  projectId: string,
  f: { search?: string; environment?: string; since?: string; limit?: number; offset?: number; userId?: string },
): Promise<Record<string, unknown>[]> {
  const clauses = ["t.project_id = ?", "t.user_id IS NOT NULL"];
  const params: unknown[] = [projectId];
  if (f.environment) { clauses.push("t.environment = ?"); params.push(f.environment); }
  if (f.userId) { clauses.push("t.user_id = ?"); params.push(f.userId); }
  if (f.search?.trim()) { clauses.push("t.user_id LIKE ? ESCAPE '\\'"); params.push(likeContains(f.search.trim())); }
  if (f.since) { clauses.push("t.timestamp >= ?"); params.push(f.since); }
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const { results } = await env.DB.prepare(
    `SELECT t.user_id, COUNT(*) AS trace_count, COUNT(DISTINCT t.session_id) AS session_count,
       MIN(t.timestamp) AS first_at, MAX(t.timestamp) AS last_at,
       SUM(o.tokens_in) AS tokens_in, SUM(o.tokens_out) AS tokens_out, SUM(o.cost_usd) AS cost_usd,
       SUM(o.observation_count) AS observation_count, SUM(o.error_count) AS error_count
     FROM traces t LEFT JOIN (
       SELECT trace_id, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out, SUM(cost_usd) AS cost_usd,
              COUNT(*) AS observation_count, SUM(level = 'ERROR') AS error_count
       FROM observations WHERE project_id = ? GROUP BY trace_id
     ) o ON o.trace_id = t.id
     WHERE ${clauses.join(" AND ")}
     GROUP BY t.user_id ORDER BY last_at DESC LIMIT ? OFFSET ?`,
  )
    .bind(projectId, ...params, limit, Math.max(f.offset ?? 0, 0))
    .all<Row>();
  return results.map((r) => ({
    id: r.user_id,
    traceCount: r.trace_count,
    sessionCount: r.session_count,
    observationCount: r.observation_count ?? 0,
    errorCount: r.error_count ?? 0,
    firstAt: r.first_at,
    lastAt: r.last_at,
    usage: { input: r.tokens_in ?? null, output: r.tokens_out ?? null },
    costUsd: r.cost_usd ?? null,
  }));
}

export async function getSession(env: Env, projectId: string, id: string): Promise<Record<string, unknown> | null> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM traces WHERE session_id = ? AND project_id = ? ORDER BY timestamp ASC",
  )
    .bind(id, projectId)
    .all<Row>();
  if (results.length === 0) return null;
  const scores = await env.DB.prepare("SELECT * FROM scores WHERE session_id = ? AND project_id = ? ORDER BY timestamp ASC")
    .bind(id, projectId)
    .all<Row>();
  return {
    id,
    traces: results.map(rowToTrace),
    scores: scores.results.map(rowToScore),
  };
}

export async function listScores(
  env: Env,
  projectId: string,
  f: { traceId?: string; name?: string; source?: string; since?: string; limit?: number; offset?: number },
): Promise<Record<string, unknown>[]> {
  const clauses: string[] = ["project_id = ?"];
  const params: unknown[] = [projectId];
  if (f.traceId) { clauses.push("trace_id = ?"); params.push(f.traceId); }
  if (f.name) { clauses.push("name = ?"); params.push(f.name); }
  if (f.source) { clauses.push("source = ?"); params.push(f.source); }
  if (f.since) { clauses.push("timestamp >= ?"); params.push(f.since); }
  const where = `WHERE ${clauses.join(" AND ")}`;
  const limit = Math.min(Math.max(f.limit ?? 100, 1), 1000);
  const { results } = await env.DB.prepare(
    `SELECT * FROM scores ${where} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`,
  )
    .bind(...params, limit, Math.max(f.offset ?? 0, 0))
    .all<Row>();
  return results.map(rowToScore);
}

/** Delete a trace with its observations and scores. False when the project has no such trace. */
export async function deleteTrace(env: Env, projectId: string, id: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT id FROM traces WHERE id = ? AND project_id = ?").bind(id, projectId).first<Row>();
  if (!row) return false;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM scores WHERE trace_id = ? AND project_id = ?").bind(id, projectId),
    env.DB.prepare("DELETE FROM observations WHERE trace_id = ? AND project_id = ?").bind(id, projectId),
    env.DB.prepare("DELETE FROM traces WHERE id = ? AND project_id = ?").bind(id, projectId),
  ]);
  return true;
}

/** Delete one score. False when the project has no such score. */
export async function deleteScore(env: Env, projectId: string, id: string): Promise<boolean> {
  const r = await env.DB.prepare("DELETE FROM scores WHERE id = ? AND project_id = ?").bind(id, projectId).run();
  return (r.meta.changes ?? 0) > 0;
}

/** Daily usage per model over generations (observations with a model). */
export async function dailyMetrics(
  env: Env,
  projectId: string,
  f: { since?: string; until?: string; environment?: string },
): Promise<Record<string, unknown>[]> {
  const since = f.since ?? new Date(Date.now() - 7 * 86_400_000).toISOString();
  const params: unknown[] = [projectId, since];
  let untilClause = "";
  if (f.until) { untilClause = "AND start_time < ?"; params.push(f.until); }
  if (f.environment) { untilClause += " AND environment = ?"; params.push(f.environment); }

  const { results } = await env.DB.prepare(
    `SELECT substr(start_time, 1, 10) AS date, COALESCE(model, '(none)') AS model,
       COUNT(*) AS count,
       COALESCE(SUM(tokens_in), 0) AS tokens_in,
       COALESCE(SUM(tokens_out), 0) AS tokens_out,
       COALESCE(SUM(cost_usd), 0) AS cost_usd,
       SUM(CASE WHEN level = 'ERROR' THEN 1 ELSE 0 END) AS error_count
     FROM observations
     WHERE project_id = ? AND start_time >= ? ${untilClause} AND (model IS NOT NULL OR type = 'generation')
     GROUP BY date, model ORDER BY date ASC, model ASC`,
  )
    .bind(...params)
    .all<Row>();

  // Latency percentiles: SQLite has no percentile function, so compute in JS.
  const lat = await env.DB.prepare(
    `SELECT substr(start_time, 1, 10) AS date, COALESCE(model, '(none)') AS model, start_time, end_time
     FROM observations
     WHERE project_id = ? AND start_time >= ? ${untilClause} AND end_time IS NOT NULL
       AND (model IS NOT NULL OR type = 'generation')
     LIMIT 50000`,
  )
    .bind(...params)
    .all<Row>();
  const buckets = new Map<string, number[]>();
  for (const r of lat.results) {
    const key = `${r.date}|${r.model}`;
    const ms = Date.parse(r.end_time as string) - Date.parse(r.start_time as string);
    if (!Number.isFinite(ms)) continue;
    let arr = buckets.get(key);
    if (!arr) buckets.set(key, (arr = []));
    arr.push(ms);
  }

  return results.map((r) => {
    const arr = (buckets.get(`${r.date}|${r.model}`) ?? []).sort((a, b) => a - b);
    return {
      date: r.date,
      model: r.model,
      count: r.count,
      errorCount: r.error_count,
      tokensIn: r.tokens_in,
      tokensOut: r.tokens_out,
      costUsd: r.cost_usd,
      latencyMs: {
        avg: arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null,
        p50: percentile(arr, 0.5),
        p95: percentile(arr, 0.95),
      },
    };
  });
}

function percentile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, idx)]!;
}
