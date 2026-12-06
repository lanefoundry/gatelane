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
export type ScoreDataType = "NUMERIC" | "CATEGORICAL" | "BOOLEAN" | "TEXT" | "CORRECTION";
export const SCORE_DATA_TYPES: ReadonlyArray<ScoreDataType> = ["NUMERIC", "CATEGORICAL", "BOOLEAN", "TEXT", "CORRECTION"];
/** TEXT scores hold 1–500 characters (Langfuse limit). */
export const TEXT_SCORE_MAX = 500;
export type ScoreSource = "API" | "EVAL" | "ANNOTATION";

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
function pick<T>(next: T | undefined, prev: T): T {
  return next === undefined ? prev : next;
}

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

export async function upsertTrace(env: Env, projectId: string, t: TraceInput): Promise<void> {
  const prev = await env.DB.prepare("SELECT * FROM traces WHERE id = ?").bind(t.id).first<Row>();
  assertOwner(prev, projectId, "trace", t.id);
  const prevTags = prev ? (parseJson(prev.tags, []) as string[]) : [];
  const tags = t.tags ? [...new Set([...prevTags, ...t.tags])] : prevTags;
  const prevMeta = prev ? (parseJson(prev.metadata, {}) as Record<string, unknown>) : {};
  const metadata = t.metadata ? { ...prevMeta, ...t.metadata } : prevMeta;
  const ts = nowIso();

  await env.DB.prepare(
    `INSERT OR REPLACE INTO traces
      (id, name, user_id, session_id, tags, metadata, input, output, release, version,
       environment, timestamp, created_at, updated_at, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      t.id,
      pick(t.name, (prev?.name as string | null) ?? null),
      pick(t.userId, (prev?.user_id as string | null) ?? null),
      pick(t.sessionId, (prev?.session_id as string | null) ?? null),
      JSON.stringify(tags),
      JSON.stringify(metadata),
      pick(toJson(t.input), (prev?.input as string | null) ?? null),
      pick(toJson(t.output), (prev?.output as string | null) ?? null),
      pick(t.release, (prev?.release as string | null) ?? null),
      pick(t.version, (prev?.version as string | null) ?? null),
      t.environment ?? (prev?.environment as string | undefined) ?? "default",
      earliest(t.timestamp, prev?.timestamp as string | undefined) ?? ts,
      (prev?.created_at as string | undefined) ?? ts,
      ts,
      projectId,
    )
    .run();
}

/** The earlier of two ISO timestamps; a trace starts when its first span starts. */
function earliest(a: string | null | undefined, b: string | null | undefined): string | undefined {
  if (!a) return b ?? undefined;
  if (!b) return a;
  return a < b ? a : b;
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
  const prev = await env.DB.prepare("SELECT * FROM observations WHERE id = ?").bind(o.id).first<Row>();
  assertOwner(prev, projectId, "observation", o.id);
  const prevMeta = prev ? (parseJson(prev.metadata, {}) as Record<string, unknown>) : {};
  const metadata = o.metadata ? { ...prevMeta, ...o.metadata } : prevMeta;
  const ts = nowIso();
  const startTime = o.startTime ?? (prev?.start_time as string | undefined) ?? ts;

  await ensureTrace(env, projectId, o.traceId, startTime);

  const p = <T>(next: T | undefined, col: string): T | null =>
    pick(next, (prev?.[col] as T | null | undefined) ?? null);

  const model = p(o.model, "model");
  const usageDetails = p(toJson(o.usageDetails), "usage_details");
  let costDetails = p(toJson(o.costDetails), "cost_details");
  const tokensIn = p(o.tokensIn, "tokens_in");
  const tokensOut = p(o.tokensOut, "tokens_out");
  let costUsd = p(o.costUsd, "cost_usd");
  if (costUsd === null && model) {
    // Price each usage bucket (cache reads, cache writes, reasoning) separately.
    const details = parseJson(usageDetails as string | null) as Record<string, number> | null;
    const inferred = await inferCost(env, model, { tokensIn, tokensOut, details }, startTime, projectId);
    if (inferred) {
      costUsd = inferred.total;
      if (costDetails === null) costDetails = JSON.stringify(inferred.details);
    }
  }

  await env.DB.prepare(
    `INSERT OR REPLACE INTO observations
      (id, trace_id, parent_observation_id, type, name, start_time, end_time, completion_start_time,
       model, model_parameters, input, output, metadata, level, status_message,
       tokens_in, tokens_out, cost_usd, usage_details, cost_details, prompt_name, prompt_version, environment,
       created_at, updated_at, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      o.id,
      o.traceId,
      p(o.parentObservationId, "parent_observation_id"),
      o.type ?? (prev?.type as string | undefined) ?? "span",
      p(o.name, "name"),
      startTime,
      p(o.endTime, "end_time"),
      p(o.completionStartTime, "completion_start_time"),
      model,
      p(toJson(o.modelParameters), "model_parameters"),
      p(toJson(o.input), "input"),
      p(toJson(o.output), "output"),
      JSON.stringify(metadata),
      o.level ?? (prev?.level as string | undefined) ?? "DEFAULT",
      p(o.statusMessage, "status_message"),
      tokensIn,
      tokensOut,
      costUsd,
      usageDetails,
      costDetails,
      p(o.promptName, "prompt_name"),
      p(o.promptVersion, "prompt_version"),
      o.environment ?? (prev?.environment as string | undefined) ?? "default",
      (prev?.created_at as string | undefined) ?? ts,
      ts,
      projectId,
    )
    .run();

  const type = o.type ?? (prev?.type as string | undefined) ?? "span";
  if (type === "guardrail") {
    const output = p(toJson(o.output), "output");
    await scoreGuardrailObservation(env, projectId, {
      id: o.id,
      traceId: o.traceId,
      name: p(o.name, "name"),
      output,
      metadata,
      level: o.level ?? (prev?.level as string | undefined) ?? null,
    });
  }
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
  let value: number | null = null;
  let stringValue: string | null = null;
  let dataType: ScoreDataType = s.dataType ?? "NUMERIC";

  if (!SCORE_DATA_TYPES.includes(dataType)) {
    throw new ValidationError(`dataType must be one of: ${SCORE_DATA_TYPES.join(", ")}`);
  }
  if (typeof s.value === "boolean") {
    value = s.value ? 1 : 0;
    dataType = s.dataType ?? "BOOLEAN";
  } else if (typeof s.value === "string") {
    stringValue = s.value;
    dataType = s.dataType ?? "CATEGORICAL";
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

  if (s.configId) {
    const cfg = await env.DB.prepare("SELECT * FROM score_configs WHERE id = ? AND project_id = ?").bind(s.configId, projectId).first<Row>();
    if (!cfg) throw new ValidationError(`score config "${s.configId}" not found`);
    if (cfg.archived) throw new ValidationError(`score config "${cfg.name}" is archived`);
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

  await env.DB.prepare(
    `INSERT OR REPLACE INTO scores
      (id, trace_id, observation_id, session_id, name, value, string_value, data_type,
       source, comment, author, metadata, timestamp, config_id, queue_id, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
    )
    .run();
  return id;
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
  f: { traceId?: string; name?: string; source?: string; since?: string; limit?: number },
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
    `SELECT * FROM scores ${where} ORDER BY timestamp DESC LIMIT ?`,
  )
    .bind(...params, limit)
    .all<Row>();
  return results.map(rowToScore);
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
