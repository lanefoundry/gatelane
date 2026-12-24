/**
 * Tracing HTTP API (Langfuse parity, P1).
 *
 *   POST /v1/ingestion          batch events (trace / observation / score)
 *   POST /v1/otel/v1/traces     OTLP/HTTP JSON or protobuf
 *                               (also at /api/public/otel/v1/traces, Langfuse's path)
 *   GET  /v1/traces             list with filters
 *   GET  /v1/traces/:id         trace + observation tree + scores
 *   GET  /v1/sessions           sessions (traces grouped by session_id)
 *   GET  /v1/sessions/:id
 *   GET  /v1/users              users seen in traces (search, rollups); /v1/users/:id
 *   GET  /v1/traces?search=…&searchType=content   full-text search over ids, names, input / output / metadata
 *   POST /v1/scores             create a score
 *   GET  /v1/scores             list (limit / offset)
 *   DELETE /v1/traces/:id       trace + its observations and scores
 *   DELETE /v1/scores/:id
 *   GET  /v1/metrics/daily      usage per day × model
 *   GET  /v1/environments       environments seen in the project's traces
 *
 * Every route is project-scoped (see auth.ts): a project API key
 * (`Basic base64(pk:sk)`, the form Langfuse SDKs send, or `Bearer sk`) reads
 * and writes its own project; the capture and admin tokens pick one with
 * `X-Gatelane-Project` (default `default`).
 */
import { Hono, type Context, type Handler } from "hono";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import type { Env } from "./types.js";
import {
  OBSERVATION_TYPES,
  ProjectConflictError,
  ValidationError,
  dailyMetrics,
  deleteScore,
  deleteTrace,
  getSession,
  getTrace,
  insertScore,
  listScores,
  listSessions,
  listUsers,
  listTraces,
  upsertObservation,
  upsertTrace,
  writeEvent,
  writeIngestionBatch,
  type IngestionWrite,
  type Level,
  type ObservationInput,
  type ObservationType,
  type ScoreInput,
  type TraceInput,
} from "./tracing-store.js";
import { mapOtlpTraces, type OtlpTraceRequest } from "./otlp.js";
import { traceToVector, vectorYaml } from "./attack-vector.js";
import { decodeOtlpTraceRequest } from "./otlp-protobuf.js";
import { normalizeCost, normalizeUsage } from "./usage.js";

export const tracingApi = new Hono<AppEnv>();

// --- auth --------------------------------------------------------------------

export { isAdminRequest, requireToken, tokenFromAuthHeader } from "./auth.js";

for (const path of ["/ingestion", "/otel/*", "/traces", "/traces/*", "/sessions", "/sessions/*", "/users", "/users/*", "/scores", "/scores/*", "/metrics/daily", "/environments"]) {
  tracingApi.use(path, requireProject);
}

// --- ingestion ---------------------------------------------------------------

type IngestionEvent = { id?: string; type?: string; timestamp?: string; body?: Record<string, unknown> };

export const s = (v: unknown): string | null | undefined =>
  v === undefined ? undefined : v === null ? null : String(v);
/**
 * A timestamp as UTC ISO-8601. Stored timestamps are compared as strings (time
 * filters, ordering, metrics windows), so an offset like +08:00 must not be kept.
 */
export const ts = (v: unknown): string | null | undefined => {
  const t = s(v);
  if (!t) return t;
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) throw new ValidationError(`invalid timestamp "${t}"`);
  return new Date(ms).toISOString();
};
/** A `since`/`until` query value as UTC ISO; unparsable values pass through unchanged. */
const isoQuery = (v: string | undefined): string | undefined => {
  if (!v) return v;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? v : new Date(ms).toISOString();
};
export const n = (v: unknown): number | null | undefined => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : undefined;
};
export const obj = (v: unknown): Record<string, unknown> | null | undefined =>
  v === undefined ? undefined : v === null ? null : typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function toTraceInput(b: Record<string, unknown>, eventTs?: string): TraceInput {
  if (!b.id) throw new ValidationError("trace body.id is required");
  return {
    id: String(b.id),
    name: s(b.name),
    userId: s(b.userId),
    sessionId: s(b.sessionId),
    tags: Array.isArray(b.tags) ? b.tags.map(String) : undefined,
    metadata: obj(b.metadata),
    input: b.input,
    output: b.output,
    release: s(b.release),
    version: s(b.version),
    environment: s(b.environment),
    timestamp: ts(b.timestamp) ?? ts(eventTs),
  };
}

function toObservationInput(b: Record<string, unknown>, type: ObservationType | undefined): ObservationInput {
  if (!b.id) throw new ValidationError("observation body.id is required");
  if (!b.traceId) throw new ValidationError("observation body.traceId is required");
  const rawUsage = obj(b.usageDetails) ?? obj(b.usage);
  const usage = normalizeUsage(rawUsage);
  const cost = normalizeCost(obj(b.costDetails));
  // Legacy `usage` may carry cost fields (Langfuse v2 SDKs).
  const legacyCost = n(rawUsage?.totalCost);
  const bodyType = s(b.type)?.toLowerCase();
  const resolvedType =
    type ?? (bodyType && (OBSERVATION_TYPES as string[]).includes(bodyType) ? (bodyType as ObservationType) : undefined);
  return {
    id: String(b.id),
    traceId: String(b.traceId),
    parentObservationId: s(b.parentObservationId),
    type: resolvedType,
    name: s(b.name),
    startTime: ts(b.startTime),
    endTime: ts(b.endTime),
    completionStartTime: ts(b.completionStartTime),
    model: s(b.model),
    modelParameters: obj(b.modelParameters),
    input: b.input,
    output: b.output,
    metadata: obj(b.metadata),
    level: s(b.level)?.toUpperCase() as Level | undefined,
    statusMessage: s(b.statusMessage),
    tokensIn: rawUsage ? usage.tokensIn : undefined,
    tokensOut: rawUsage ? usage.tokensOut : undefined,
    usageDetails: rawUsage ? usage.details : undefined,
    costDetails: cost.details ?? undefined,
    costUsd: n(b.totalCost) ?? cost.total ?? legacyCost,
    promptName: s(b.promptName),
    promptVersion: n(b.promptVersion),
    environment: s(b.environment),
  };
}

export function toScoreInput(b: Record<string, unknown>): ScoreInput {
  if (!b.name) throw new ValidationError("score body.name is required");
  const v = b.value;
  const dataType = s(b.dataType)?.toUpperCase() as ScoreInput["dataType"];
  // A corrected output may be structured (Langfuse's JSON mode); store it as JSON text.
  const value =
    typeof v === "number" || typeof v === "string" || typeof v === "boolean"
      ? v
      : dataType === "CORRECTION" && v !== null && v !== undefined
        ? JSON.stringify(v)
        : null;
  return {
    id: s(b.id),
    traceId: s(b.traceId),
    observationId: s(b.observationId),
    sessionId: s(b.sessionId),
    name: String(b.name),
    value,
    dataType,
    source: s(b.source)?.toUpperCase() as ScoreInput["source"],
    comment: s(b.comment),
    author: s(b.author),
    metadata: obj(b.metadata),
    timestamp: ts(b.timestamp),
    configId: s(b.configId),
  };
}

const EVENT_OBSERVATION_TYPE: Record<string, ObservationType | undefined> = {
  "span-create": "span",
  "span-update": "span",
  "generation-create": "generation",
  "generation-update": "generation",
  "event-create": "event",
  "observation-create": undefined,
  "observation-update": undefined,
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export async function applyIngestionEvent(env: Env, projectId: string, ev: IngestionEvent): Promise<void> {
  await writeEvent(env, projectId, parseEvent(ev));
}

function parseEvent(ev: IngestionEvent): IngestionWrite {
  if (!isObject(ev)) throw new ValidationError("event must be a JSON object");
  const body = ev.body;
  if (!body || typeof body !== "object") throw new ValidationError("event body is required");
  const type = ev.type ?? "";
  if (type === "trace-create") return { kind: "trace", data: toTraceInput(body, ev.timestamp) };
  if (type === "score-create") {
    return { kind: "score", data: toScoreInput(body) };
  }
  if (type in EVENT_OBSERVATION_TYPE) {
    const o = toObservationInput(body, EVENT_OBSERVATION_TYPE[type]);
    // An update event must not reset an existing type to the event's default.
    if (type.endsWith("-update") && type !== "observation-update") {
      const bodyType = s(body.type);
      if (!bodyType) o.type = undefined;
    }
    if (type === "event-create" && !o.endTime) o.endTime = o.startTime ?? ts(ev.timestamp);
    if (!o.startTime && type.endsWith("-create")) o.startTime = ts(ev.timestamp);
    return { kind: "observation", data: o };
  }
  throw new ValidationError(`unknown event type "${type}"`);
}

const ingestionHandler = async (c: Context<AppEnv>) => {
  let payload: { batch?: IngestionEvent[] } | null;
  try {
    payload = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON" }, 400);
  }
  if (!isObject(payload)) return c.json({ error: "body must be a JSON object" }, 400);
  if (!Array.isArray(payload.batch)) return c.json({ error: "body.batch must be an array" }, 400);
  if (payload.batch.length > 1000) return c.json({ error: "batch too large (max 1000)" }, 413);

  // Traces first so observations attach to a named trace; scores last.
  const order = (t?: string) => (t === "trace-create" ? 0 : t === "score-create" ? 2 : 1);
  // A null or non-object item is reported on its own; the rest of the batch still applies.
  const typeOf = (ev: unknown) => (isObject(ev) && typeof ev.type === "string" ? ev.type : undefined);
  const events = payload.batch.map((ev, i) => ({ ev, i })).sort((a, b) => order(typeOf(a.ev)) - order(typeOf(b.ev)));

  const successes: Array<{ id: string; status: number }> = [];
  const errors: Array<{ id: string; status: number; message: string }> = [];
  const ids: string[] = [];
  const writes: IngestionWrite[] = [];
  const recordError = (id: string, err: unknown) => {
    const status = err instanceof ProjectConflictError ? 409 : err instanceof ValidationError ? 400 : 500;
    errors.push({ id, status, message: err instanceof Error ? err.message : String(err) });
  };
  for (const { ev, i } of events) {
    const id = isObject(ev) && ev.id != null ? String(ev.id) : String(i);
    try {
      writes.push(parseEvent(ev));
      ids.push(id);
    } catch (err) {
      recordError(id, err);
    }
  }
  const failures = await writeIngestionBatch(c.env, projectOf(c), writes);
  ids.forEach((id, index) => {
    if (failures.has(index)) recordError(id, failures.get(index));
    else successes.push({ id, status: 201 });
  });
  return c.json({ successes, errors }, 207);
};

tracingApi.post("/ingestion", ingestionHandler);

// --- OTLP --------------------------------------------------------------------

async function readBodyBytes(req: Request): Promise<Uint8Array> {
  const enc = req.headers.get("content-encoding")?.toLowerCase();
  if (enc === "gzip" || enc === "deflate") {
    const stream = req.body?.pipeThrough(new DecompressionStream(enc));
    return stream ? new Uint8Array(await new Response(stream).arrayBuffer()) : new Uint8Array();
  }
  return new Uint8Array(await req.arrayBuffer());
}

/** Encode an `ExportTraceServiceResponse` (empty on full success). */
function encodeExportResponse(rejected: number, message: string): Uint8Array<ArrayBuffer> {
  if (rejected === 0) return new Uint8Array();
  const varint = (v: number) => {
    const out: number[] = [];
    while (v > 0x7f) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(v);
    return out;
  };
  const msg = new TextEncoder().encode(message);
  const inner = [0x08, ...varint(rejected), 0x12, ...varint(msg.length), ...msg];
  return new Uint8Array([0x0a, ...varint(inner.length), ...inner]);
}

/**
 * OTLP/HTTP trace export, JSON or protobuf (`application/x-protobuf`), gzip /
 * deflate. Mounted at `/v1/otel/v1/traces` and at Langfuse's path
 * `/api/public/otel/v1/traces` so the official Langfuse SDKs can point here.
 */
export const otlpTracesHandler: Handler<AppEnv> = async (c) => {
  const ct = c.req.header("content-type")?.toLowerCase() ?? "";
  const isProtobuf = ct.includes("protobuf");
  let body: OtlpTraceRequest;
  try {
    const bytes = await readBodyBytes(c.req.raw);
    body = isProtobuf
      ? decodeOtlpTraceRequest(bytes)
      : (JSON.parse(new TextDecoder().decode(bytes)) as OtlpTraceRequest);
  } catch (err) {
    return c.json({ error: isProtobuf ? `invalid OTLP protobuf: ${String(err)}` : "invalid JSON" }, 400);
  }
  if (!isObject(body)) return c.json({ error: "body must be a JSON object" }, 400);
  if (body.resourceSpans !== undefined && !Array.isArray(body.resourceSpans)) {
    return c.json({ error: "resourceSpans must be an array" }, 400);
  }
  const { traces, observations } = mapOtlpTraces(body);
  let rejected = 0;
  const messages: string[] = [];
  for (const t of traces) {
    try {
      await upsertTrace(c.env, projectOf(c), t);
    } catch (err) {
      messages.push(String(err));
    }
  }
  for (const o of observations) {
    try {
      await upsertObservation(c.env, projectOf(c), o);
    } catch (err) {
      rejected++;
      messages.push(String(err));
    }
  }
  const errorMessage = messages.slice(0, 5).join("; ");
  if (isProtobuf) {
    return c.body(encodeExportResponse(rejected, errorMessage), 200, { "content-type": "application/x-protobuf" });
  }
  return c.json(rejected > 0 ? { partialSuccess: { rejectedSpans: rejected, errorMessage } } : { partialSuccess: {} }, 200);
};

tracingApi.post("/otel/v1/traces", otlpTracesHandler);

/** Langfuse-compatible paths, mounted at `/api/public`. */
export const langfuseCompatApi = new Hono<AppEnv>();
langfuseCompatApi.use("/otel/*", requireProject);
langfuseCompatApi.post("/otel/v1/traces", otlpTracesHandler);

// Langfuse JS SDK v3 / Python SDK v2 batch path.
langfuseCompatApi.use("/ingestion", requireProject);
langfuseCompatApi.post("/ingestion", ingestionHandler);

/**
 * Langfuse's legacy single-object endpoints (still called by older SDKs and
 * hand-written clients): each body becomes one ingestion event.
 *   POST /traces, /spans, /generations, /events, /scores; PATCH /spans, /generations
 */
const LEGACY: Array<{ method: "post" | "patch"; path: string; type: string; idField?: string }> = [
  { method: "post", path: "/traces", type: "trace-create" },
  { method: "post", path: "/spans", type: "span-create" },
  { method: "patch", path: "/spans", type: "span-update", idField: "spanId" },
  { method: "post", path: "/generations", type: "generation-create" },
  { method: "patch", path: "/generations", type: "generation-update", idField: "generationId" },
  { method: "post", path: "/events", type: "event-create" },
  { method: "post", path: "/scores", type: "score-create" },
];
for (const { method, path, type, idField } of LEGACY) {
  langfuseCompatApi.use(path, requireProject);
  langfuseCompatApi[method](path, async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "invalid JSON" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "body must be a JSON object" }, 400);
    const id = (idField ? body[idField] : undefined) ?? body.id ?? crypto.randomUUID();
    if (typeof id !== "string" || !id) return c.json({ error: `${idField ?? "id"} must be a string` }, 400);
    // Legacy PATCH bodies may omit traceId: take it from the observation being updated.
    if (method === "patch" && !body.traceId) {
      const row = await c.env.DB.prepare("SELECT trace_id FROM observations WHERE id = ? AND project_id = ?").bind(id, projectOf(c)).first<{ trace_id: string }>();
      if (!row) return c.json({ error: `observation ${id} not found` }, 404);
      body.traceId = row.trace_id;
    }
    try {
      await applyIngestionEvent(c.env, projectOf(c), { id: crypto.randomUUID(), type, timestamp: new Date().toISOString(), body: { ...body, id } });
    } catch (err) {
      if (err instanceof ProjectConflictError) return c.json({ error: err.message }, 409);
      if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
      throw err;
    }
    return c.json({ id }, method === "post" ? 201 : 200);
  });
}

// --- reads -------------------------------------------------------------------

const intQuery = (v: string | undefined) => (v === undefined ? undefined : Number.parseInt(v, 10) || undefined);

tracingApi.get("/traces", async (c) => {
  const q = c.req.query();
  const tags = c.req.queries("tags") ?? (q.tag ? [q.tag] : undefined);
  const traces = await listTraces(c.env, projectOf(c), {
    userId: q.userId,
    sessionId: q.sessionId,
    name: q.name,
    environment: q.environment,
    tags,
    since: isoQuery(q.since),
    until: isoQuery(q.until),
    search: q.search,
    searchContent: (c.req.queries("searchType") ?? []).includes("content"),
    limit: intQuery(q.limit),
    offset: intQuery(q.offset),
  });
  return c.json({ traces });
});

tracingApi.get("/users", async (c) => {
  const q = c.req.query();
  return c.json({ users: await listUsers(c.env, projectOf(c), { search: q.search, environment: q.environment, since: isoQuery(q.since), limit: intQuery(q.limit), offset: intQuery(q.offset) }) });
});

tracingApi.get("/users/:id", async (c) => {
  const [user] = await listUsers(c.env, projectOf(c), { userId: c.req.param("id"), limit: 1 });
  return user ? c.json(user) : c.json({ error: "user not found" }, 404);
});

const deleteTraceHandler: Handler<AppEnv> = async (c) => {
  const id = c.req.param("id") ?? "";
  if (!(await deleteTrace(c.env, projectOf(c), id))) return c.json({ error: "not found" }, 404);
  // Langfuse's DELETE /api/public/traces/:id answers 200 with a message; ours answers 204.
  return c.req.path.startsWith("/api/public/") ? c.json({ message: "Trace deleted successfully" }, 200) : c.body(null, 204);
};

const deleteScoreHandler: Handler<AppEnv> = async (c) => {
  if (!(await deleteScore(c.env, projectOf(c), c.req.param("id") ?? ""))) return c.json({ error: "not found" }, 404);
  return c.body(null, 204);
};

tracingApi.delete("/traces/:id", deleteTraceHandler);
tracingApi.delete("/scores/:id", deleteScoreHandler);

tracingApi.get("/traces/:id", async (c) => {
  const trace = await getTrace(c.env, projectOf(c), c.req.param("id"));
  return trace ? c.json(trace) : c.json({ error: "not found" }, 404);
});

/** The trace's user message as a red-team vector, to replay a suspicious production input in `gatelane eval`. */
tracingApi.get("/traces/:id/attack-vector", async (c) => {
  const trace = await getTrace(c.env, projectOf(c), c.req.param("id"));
  if (!trace) return c.json({ error: "not found" }, 404);
  const vector = traceToVector(trace);
  if (!vector) return c.json({ error: "no user message found in the trace or its generations" }, 422);
  return c.json({ vector, yaml: vectorYaml(vector, String(trace.id)) });
});

tracingApi.get("/sessions", async (c) => {
  const q = c.req.query();
  const sessions = await listSessions(c.env, projectOf(c), {
    userId: q.userId,
    environment: q.environment,
    since: isoQuery(q.since),
    limit: intQuery(q.limit),
    offset: intQuery(q.offset),
  });
  return c.json({ sessions });
});

tracingApi.get("/sessions/:id", async (c) => {
  const session = await getSession(c.env, projectOf(c), c.req.param("id"));
  return session ? c.json(session) : c.json({ error: "not found" }, 404);
});

tracingApi.post("/scores", async (c) => {
  let body: Record<string, unknown>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid JSON" }, 400);
  }
  if (!isObject(body)) return c.json({ error: "body must be a JSON object" }, 400);
  try {
    const id = await insertScore(c.env, projectOf(c), toScoreInput(body));
    return c.json({ id }, 201);
  } catch (err) {
    if (err instanceof ProjectConflictError) return c.json({ error: err.message }, 409);
    if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
    throw err;
  }
});

tracingApi.get("/scores", async (c) => {
  const q = c.req.query();
  const scores = await listScores(c.env, projectOf(c), {
    traceId: q.traceId,
    name: q.name,
    source: q.source,
    since: isoQuery(q.since),
    limit: intQuery(q.limit),
    offset: intQuery(q.offset),
  });
  return c.json({ scores });
});

/** Environments seen in the project's traces (for the dashboard's environment switcher). */
tracingApi.get("/environments", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT environment, COUNT(*) AS trace_count, MAX(timestamp) AS last_at FROM traces WHERE project_id = ? GROUP BY environment ORDER BY last_at DESC",
  ).bind(projectOf(c)).all<{ environment: string; trace_count: number; last_at: string }>();
  return c.json({ environments: results.map((r) => ({ name: r.environment, traceCount: r.trace_count, lastAt: r.last_at })) });
});

tracingApi.get("/metrics/daily", async (c) => {
  const q = c.req.query();
  const rows = await dailyMetrics(c.env, projectOf(c), { since: isoQuery(q.since), until: isoQuery(q.until), environment: q.environment });
  return c.json({ rows });
});

// Langfuse's public delete paths (DELETE /api/public/traces/:id, /api/public/scores/:id).
langfuseCompatApi.use("/traces/*", requireProject);
langfuseCompatApi.use("/scores/*", requireProject);
langfuseCompatApi.delete("/traces/:id", deleteTraceHandler);
langfuseCompatApi.delete("/scores/:id", deleteScoreHandler);
