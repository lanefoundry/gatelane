/**
 * Metrics API v2 (P9), Langfuse-compatible query object:
 *
 *   GET  /api/public/v2/metrics?query=<json>     (Langfuse path)
 *   GET  /v1/metrics/query?query=<json>, POST /v1/metrics/query { ...query }
 *
 * Views: observations, scores-numeric, scores-boolean, scores-categorical.
 * Rows in the time range are read from D1 and aggregated here, so every
 * dimension, filter and aggregation behaves the same on D1 and in tests.
 * Result rows carry the dimension fields, `time_dimension` (bucket start, ISO)
 * and one `<aggregation>_<measure>` key per metric, as Langfuse returns them.
 */
import { Hono } from "hono";
import type { Env } from "./types.js";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { ValidationError } from "./tracing-store.js";

type Row = Record<string, unknown>;
type Value = string | number | boolean | null | string[];

export type View = "observations" | "scores-numeric" | "scores-boolean" | "scores-categorical";
const VIEWS: View[] = ["observations", "scores-numeric", "scores-boolean", "scores-categorical"];
const AGGREGATIONS = ["sum", "avg", "count", "max", "min", "p50", "p75", "p90", "p95", "p99", "histogram"] as const;
type Aggregation = (typeof AGGREGATIONS)[number];
const GRANULARITIES = ["auto", "minute", "hour", "day", "week", "month"] as const;
type Granularity = (typeof GRANULARITIES)[number];

export interface MetricsFilter { column: string; operator: string; value?: unknown; type: string; key?: string }
export interface MetricsQuery {
  view: View;
  dimensions?: { field: string }[];
  metrics: { measure: string; aggregation: Aggregation }[];
  filters?: MetricsFilter[];
  timeDimension?: { granularity: Granularity } | null;
  fromTimestamp: string;
  toTimestamp: string;
  orderBy?: { field: string; direction: "asc" | "desc" }[] | null;
  config?: { bins?: number; row_limit?: number };
}

interface ViewDef {
  dims: Record<string, (r: Row) => Value>;
  /** Filterable only: too many distinct values to group by. */
  filterOnly: Record<string, (r: Row) => Value>;
  measures: Record<string, (r: Row) => number | null>;
  time: (r: Row) => string;
  metadata: (r: Row) => Record<string, unknown>;
}

const json = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string") return fallback;
  try { return JSON.parse(v) as T; } catch { return fallback; }
};
const ms = (a: unknown, b: unknown): number | null => {
  if (typeof a !== "string" || typeof b !== "string") return null;
  const d = Date.parse(b) - Date.parse(a);
  return Number.isFinite(d) && d >= 0 ? d : null;
};
const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const costPart = (r: Row, prefix: "input" | "output"): number | null => {
  const d = json<Record<string, number> | null>(r.cost_details, null);
  if (!d) return null;
  const ks = Object.keys(d).filter((k) => k === prefix || k.startsWith(`${prefix}_`));
  return ks.length ? ks.reduce((a, k) => a + Number(d[k] ?? 0), 0) : null;
};
const tokens = (r: Row) => (num(r.tokens_in) ?? 0) + (num(r.tokens_out) ?? 0);

const OBSERVATIONS: ViewDef = {
  dims: {
    environment: (r) => str(r.environment),
    type: (r) => str(r.type)?.toUpperCase() ?? null,
    name: (r) => str(r.name),
    level: (r) => str(r.level),
    version: (r) => str(r.trace_version),
    tags: (r) => json<string[]>(r.trace_tags, []),
    release: (r) => str(r.trace_release),
    traceName: (r) => str(r.trace_name),
    traceRelease: (r) => str(r.trace_release),
    traceVersion: (r) => str(r.trace_version),
    providedModelName: (r) => str(r.model),
    promptName: (r) => str(r.prompt_name),
    promptVersion: (r) => num(r.prompt_version),
    isRootObservation: (r) => r.parent_observation_id === null || r.parent_observation_id === undefined,
    startTimeMonth: (r) => String(r.start_time).slice(0, 7),
  },
  filterOnly: {
    id: (r) => str(r.id),
    traceId: (r) => str(r.trace_id),
    userId: (r) => str(r.trace_user_id),
    sessionId: (r) => str(r.trace_session_id),
    parentObservationId: (r) => str(r.parent_observation_id),
    startTime: (r) => str(r.start_time),
    endTime: (r) => str(r.end_time),
  },
  measures: {
    count: () => 1,
    latency: (r) => ms(r.start_time, r.end_time),
    streamingLatency: (r) => ms(r.completion_start_time, r.end_time),
    inputTokens: (r) => num(r.tokens_in),
    outputTokens: (r) => num(r.tokens_out),
    totalTokens: (r) => (r.tokens_in == null && r.tokens_out == null ? null : tokens(r)),
    outputTokensPerSecond: (r) => {
      const l = ms(r.start_time, r.end_time);
      return l && r.tokens_out != null ? Number(r.tokens_out) / (l / 1000) : null;
    },
    tokensPerSecond: (r) => {
      const l = ms(r.start_time, r.end_time);
      return l && (r.tokens_in != null || r.tokens_out != null) ? tokens(r) / (l / 1000) : null;
    },
    inputCost: (r) => costPart(r, "input"),
    outputCost: (r) => costPart(r, "output"),
    totalCost: (r) => num(r.cost_usd),
    timeToFirstToken: (r) => ms(r.start_time, r.completion_start_time),
    countScores: (r) => num(r.score_count) ?? 0,
  },
  time: (r) => String(r.start_time),
  metadata: (r) => json<Record<string, unknown>>(r.metadata, {}),
};

function scoreView(extra: Record<string, (r: Row) => Value>): ViewDef {
  return {
    dims: {
      environment: (r) => str(r.trace_environment),
      name: (r) => str(r.name),
      source: (r) => str(r.source),
      dataType: (r) => str(r.data_type),
      configId: (r) => str(r.config_id),
      timestampMonth: (r) => String(r.timestamp).slice(0, 7),
      timestampDay: (r) => String(r.timestamp).slice(0, 10),
      traceName: (r) => str(r.trace_name),
      tags: (r) => json<string[]>(r.trace_tags, []),
      traceRelease: (r) => str(r.trace_release),
      traceVersion: (r) => str(r.trace_version),
      observationName: (r) => str(r.observation_name),
      ...extra,
    },
    filterOnly: {
      id: (r) => str(r.id),
      traceId: (r) => str(r.trace_id),
      userId: (r) => str(r.trace_user_id),
      sessionId: (r) => str(r.session_id) ?? str(r.trace_session_id),
      observationId: (r) => str(r.observation_id),
      timestamp: (r) => str(r.timestamp),
    },
    measures: { count: () => 1, value: (r) => num(r.value) },
    time: (r) => String(r.timestamp),
    metadata: (r) => json<Record<string, unknown>>(r.metadata, {}),
  };
}

const DEFS: Record<View, ViewDef> = {
  observations: OBSERVATIONS,
  "scores-numeric": scoreView({ value: (r) => num(r.value) }),
  "scores-boolean": scoreView({ booleanValue: (r) => (r.value == null ? null : Number(r.value) === 1) }),
  "scores-categorical": scoreView({ stringValue: (r) => str(r.string_value) }),
};
// Categorical scores have no numeric value to aggregate.
delete DEFS["scores-categorical"].measures.value;

const MAX_ROWS = 200_000;

async function loadRows(env: Env, projectId: string, view: View, from: string, to: string): Promise<Row[]> {
  if (view === "observations") {
    const { results } = await env.DB.prepare(
      `SELECT o.*, t.name AS trace_name, t.tags AS trace_tags, t.release AS trace_release, t.version AS trace_version,
              t.user_id AS trace_user_id, t.session_id AS trace_session_id,
              (SELECT COUNT(*) FROM scores s WHERE s.observation_id = o.id) AS score_count
       FROM observations o LEFT JOIN traces t ON t.id = o.trace_id
       WHERE o.project_id = ? AND o.start_time >= ? AND o.start_time < ? LIMIT ${MAX_ROWS}`,
    ).bind(projectId, from, to).all<Row>();
    return results;
  }
  const types = view === "scores-numeric" ? "('NUMERIC', 'BOOLEAN')" : view === "scores-boolean" ? "('BOOLEAN')" : "('CATEGORICAL')";
  const { results } = await env.DB.prepare(
    `SELECT s.*, t.name AS trace_name, t.tags AS trace_tags, t.release AS trace_release, t.version AS trace_version,
            t.user_id AS trace_user_id, t.session_id AS trace_session_id, t.environment AS trace_environment, o.name AS observation_name
     FROM scores s LEFT JOIN traces t ON t.id = s.trace_id LEFT JOIN observations o ON o.id = s.observation_id
     WHERE s.project_id = ? AND s.data_type IN ${types} AND s.timestamp >= ? AND s.timestamp < ? LIMIT ${MAX_ROWS}`,
  ).bind(projectId, from, to).all<Row>();
  return results;
}

// --- validation -------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Validate a query; `requireTime` is false for saved dashboard widgets, which get the range at render time. */
export function parseQuery(raw: unknown, requireTime = true): MetricsQuery {
  if (!isObj(raw)) throw new ValidationError("query must be a JSON object");
  const view = raw.view as View;
  if (!VIEWS.includes(view)) throw new ValidationError(`view must be one of ${VIEWS.join(", ")}`);
  const def = DEFS[view];
  const dimensions = raw.dimensions ?? [];
  if (!Array.isArray(dimensions)) throw new ValidationError("dimensions must be an array");
  for (const d of dimensions) {
    const field = isObj(d) ? d.field : undefined;
    if (typeof field !== "string") throw new ValidationError("each dimension needs a field");
    if (field in def.filterOnly) throw new ValidationError(`"${field}" is a high cardinality dimension; use it as a filter instead`);
    if (!(field in def.dims)) throw new ValidationError(`unknown dimension "${field}" for view ${view}`);
  }
  if (!Array.isArray(raw.metrics) || raw.metrics.length === 0) throw new ValidationError("metrics must be a non-empty array");
  for (const m of raw.metrics) {
    if (!isObj(m) || typeof m.measure !== "string" || !(m.measure in def.measures)) {
      throw new ValidationError(`unknown measure "${isObj(m) ? String(m.measure) : m}" for view ${view} (${Object.keys(def.measures).join(", ")})`);
    }
    if (!AGGREGATIONS.includes(m.aggregation as Aggregation)) throw new ValidationError(`aggregation must be one of ${AGGREGATIONS.join(", ")}`);
  }
  const filters = raw.filters ?? [];
  if (!Array.isArray(filters)) throw new ValidationError("filters must be an array");
  for (const f of filters) {
    if (!isObj(f) || typeof f.column !== "string" || typeof f.operator !== "string" || typeof f.type !== "string") {
      throw new ValidationError("each filter needs column, operator and type");
    }
    if (f.column !== "metadata" && !(f.column in def.dims) && !(f.column in def.filterOnly)) {
      throw new ValidationError(`unknown filter column "${f.column}" for view ${view}`);
    }
    if ((f.type === "stringObject" || f.type === "numberObject") && typeof f.key !== "string") throw new ValidationError(`${f.type} filters need a key`);
    // Check operator and value now, not per row: a filter that only fails when rows exist
    // would let a dashboard or alert be saved and then never evaluate.
    const ops = FILTER_OPERATORS[f.type];
    if (!ops) throw new ValidationError(`unsupported filter type "${f.type}" (${Object.keys(FILTER_OPERATORS).join(", ")})`);
    if (!ops.includes(f.operator)) throw new ValidationError(`unsupported ${f.type} operator "${f.operator}" (${ops.join(", ")})`);
    if (f.type === "datetime" && Number.isNaN(Date.parse(String(f.value)))) throw new ValidationError("datetime filter needs an ISO value");
    if ((f.type === "number" || f.type === "numberObject") && !Number.isFinite(Number(f.value))) throw new ValidationError(`${f.type} filter needs a numeric value`);
  }
  const td = raw.timeDimension;
  if (td !== undefined && td !== null && (!isObj(td) || !GRANULARITIES.includes(td.granularity as Granularity))) {
    throw new ValidationError(`timeDimension.granularity must be one of ${GRANULARITIES.join(", ")}`);
  }
  const from = typeof raw.fromTimestamp === "string" ? raw.fromTimestamp : "";
  const to = typeof raw.toTimestamp === "string" ? raw.toTimestamp : "";
  if (requireTime) {
    if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) throw new ValidationError("fromTimestamp and toTimestamp must be ISO datetimes");
    if (Date.parse(to) <= Date.parse(from)) throw new ValidationError("toTimestamp must be after fromTimestamp");
    if (isObj(td)) {
      const g = resolveGranularity(td.granularity as Granularity, from, to);
      if (bucketCount(from, to, g) > MAX_BUCKETS) {
        throw new ValidationError(`time range too large for granularity "${g}" (over ${MAX_BUCKETS} buckets); use a coarser granularity or a shorter range`);
      }
    }
  }
  const orderBy = raw.orderBy ?? null;
  if (orderBy !== null && (!Array.isArray(orderBy) || orderBy.some((o) => !isObj(o) || typeof o.field !== "string" || !["asc", "desc"].includes(String(o.direction))))) {
    throw new ValidationError('orderBy must be an array of { field, direction: "asc" | "desc" }');
  }
  const config = isObj(raw.config) ? raw.config : {};
  const bins = config.bins === undefined ? 10 : Number(config.bins);
  const rowLimit = config.row_limit === undefined ? 100 : Number(config.row_limit);
  if (!Number.isInteger(bins) || bins < 1 || bins > 100) throw new ValidationError("config.bins must be 1-100");
  if (!Number.isInteger(rowLimit) || rowLimit < 1 || rowLimit > 1000) throw new ValidationError("config.row_limit must be 1-1000");
  return {
    view,
    dimensions: dimensions as { field: string }[],
    metrics: raw.metrics as MetricsQuery["metrics"],
    filters: filters as MetricsFilter[],
    timeDimension: (td as MetricsQuery["timeDimension"]) ?? null,
    fromTimestamp: from ? new Date(from).toISOString() : "",
    toTimestamp: to ? new Date(to).toISOString() : "",
    orderBy: orderBy as MetricsQuery["orderBy"],
    config: { bins, row_limit: rowLimit },
  };
}

// --- filters ----------------------------------------------------------------------

function likeOp(a: string, v: string, op: string): boolean {
  const x = a.toLowerCase();
  const y = v.toLowerCase();
  switch (op) {
    case "=": return a === v;
    case "contains": return x.includes(y);
    case "does not contain": return !x.includes(y);
    case "starts with": return x.startsWith(y);
    case "ends with": return x.endsWith(y);
    default: throw new ValidationError(`unsupported string operator "${op}"`);
  }
}
function numOp(a: number, v: number, op: string): boolean {
  switch (op) {
    case "=": return a === v;
    case ">": return a > v;
    case "<": return a < v;
    case ">=": return a >= v;
    case "<=": return a <= v;
    default: throw new ValidationError(`unsupported number operator "${op}"`);
  }
}

function matches(def: ViewDef, r: Row, f: MetricsFilter): boolean {
  const get = f.column === "metadata" ? () => (def.metadata(r)[f.key!] as Value) ?? null : (def.dims[f.column] ?? def.filterOnly[f.column])!;
  const a = get(r);
  switch (f.type) {
    case "null":
      if (f.operator === "is null") return a === null || (Array.isArray(a) && a.length === 0);
      if (f.operator === "is not null") return !(a === null || (Array.isArray(a) && a.length === 0));
      throw new ValidationError(`unsupported null operator "${f.operator}"`);
    case "boolean": {
      const want = f.value === true || f.value === "true";
      if (f.operator === "=") return a === want;
      if (f.operator === "<>") return a !== want;
      throw new ValidationError(`unsupported boolean operator "${f.operator}"`);
    }
    case "datetime": {
      const t = Date.parse(String(f.value));
      if (Number.isNaN(t)) throw new ValidationError("datetime filter needs an ISO value");
      return a !== null && numOp(Date.parse(String(a)), t, f.operator);
    }
    case "number":
    case "numberObject": {
      const n = num(a);
      return n !== null && numOp(n, Number(f.value), f.operator);
    }
    case "string":
    case "stringObject":
      return a !== null && likeOp(Array.isArray(a) ? JSON.stringify(a) : String(a), String(f.value ?? ""), f.operator);
    case "stringOptions":
    case "categoryOptions": {
      const list = Array.isArray(f.value) ? f.value.map(String) : [];
      const hit = a !== null && list.includes(String(a));
      if (f.operator === "any of") return hit;
      if (f.operator === "none of") return !hit;
      throw new ValidationError(`unsupported ${f.type} operator "${f.operator}"`);
    }
    case "arrayOptions": {
      const list = Array.isArray(f.value) ? f.value.map(String) : [];
      const have = new Set(Array.isArray(a) ? a : a === null ? [] : [String(a)]);
      if (f.operator === "any of") return list.some((x) => have.has(x));
      if (f.operator === "all of") return list.every((x) => have.has(x));
      if (f.operator === "none of") return !list.some((x) => have.has(x));
      throw new ValidationError(`unsupported arrayOptions operator "${f.operator}"`);
    }
    default:
      throw new ValidationError(`unsupported filter type "${f.type}"`);
  }
}

// --- time buckets -------------------------------------------------------------------

const STEP: Record<Exclude<Granularity, "auto" | "month">, number> = { minute: 60e3, hour: 3600e3, day: 86400e3, week: 7 * 86400e3 };

/** Most time buckets one query may produce (a year of hours is 8,760). */
export const MAX_BUCKETS = 10_000;

/** About how many buckets `g` splits the range into (months counted as 28 days, so it never undercounts). */
function bucketCount(from: string, to: string, g: Exclude<Granularity, "auto">): number {
  const span = Date.parse(to) - Date.parse(from);
  return Math.ceil(span / (g === "month" ? 28 * 86400e3 : STEP[g])) + 1;
}

/** Operators each filter type accepts (what `matches` implements). */
const FILTER_OPERATORS: Record<string, string[]> = {
  null: ["is null", "is not null"],
  boolean: ["=", "<>"],
  datetime: ["=", ">", "<", ">=", "<="],
  number: ["=", ">", "<", ">=", "<="],
  numberObject: ["=", ">", "<", ">=", "<="],
  string: ["=", "contains", "does not contain", "starts with", "ends with"],
  stringObject: ["=", "contains", "does not contain", "starts with", "ends with"],
  stringOptions: ["any of", "none of"],
  categoryOptions: ["any of", "none of"],
  arrayOptions: ["any of", "all of", "none of"],
};

export function resolveGranularity(g: Granularity, from: string, to: string): Exclude<Granularity, "auto"> {
  if (g !== "auto") return g;
  const span = Date.parse(to) - Date.parse(from);
  const target = span / 50;
  const options: [Exclude<Granularity, "auto">, number][] = [["minute", 60e3], ["hour", 3600e3], ["day", 86400e3], ["week", 7 * 86400e3], ["month", 30 * 86400e3]];
  return options.reduce((best, cur) => (Math.abs(Math.log(cur[1] / target)) < Math.abs(Math.log(best[1] / target)) ? cur : best))[0];
}

function bucketStart(iso: string, g: Exclude<Granularity, "auto">): number {
  const d = new Date(iso);
  if (g === "month") return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  if (g === "week") {
    const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    return day - ((d.getUTCDay() + 6) % 7) * 86400e3; // Monday
  }
  return Math.floor(d.getTime() / STEP[g]) * STEP[g];
}

function nextBucket(t: number, g: Exclude<Granularity, "auto">): number {
  if (g === "month") {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return t + STEP[g];
}

// --- aggregation ----------------------------------------------------------------------

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function aggregate(values: number[], agg: Aggregation, bins: number): number | [number, number, number][] | null {
  if (agg === "count") return values.length;
  if (values.length === 0) return agg === "sum" ? 0 : agg === "histogram" ? [] : null;
  switch (agg) {
    case "sum": return values.reduce((a, b) => a + b, 0);
    case "avg": return values.reduce((a, b) => a + b, 0) / values.length;
    case "max": return Math.max(...values);
    case "min": return Math.min(...values);
    case "histogram": {
      const min = Math.min(...values);
      const max = Math.max(...values);
      const width = (max - min) / bins || 1;
      const out: [number, number, number][] = Array.from({ length: max === min ? 1 : bins }, (_, i) => [min + i * width, min + (i + 1) * width, 0]);
      for (const v of values) out[Math.min(out.length - 1, Math.floor((v - min) / width))]![2]++;
      return out;
    }
    default: {
      const sorted = [...values].sort((a, b) => a - b);
      return quantile(sorted, Number(agg.slice(1)) / 100);
    }
  }
}

export async function runMetricsQuery(env: Env, projectId: string, q: MetricsQuery): Promise<{ data: Row[] }> {
  const def = DEFS[q.view];
  const rows = (await loadRows(env, projectId, q.view, q.fromTimestamp, q.toTimestamp)).filter((r) => (q.filters ?? []).every((f) => matches(def, r, f)));
  const dims = (q.dimensions ?? []).map((d) => d.field);
  const g = q.timeDimension ? resolveGranularity(q.timeDimension.granularity, q.fromTimestamp, q.toTimestamp) : null;
  const groups = new Map<string, { key: Row; rows: Row[] }>();
  for (const r of rows) {
    const key: Row = {};
    for (const d of dims) key[d] = def.dims[d]!(r);
    if (g) key.time_dimension = new Date(bucketStart(def.time(r), g)).toISOString();
    const k = JSON.stringify(key);
    const grp = groups.get(k) ?? { key, rows: [] };
    grp.rows.push(r);
    groups.set(k, grp);
  }
  // A time series gets every bucket for every group, empty ones included, so lines do not break
  // (skipped when that would exceed the row limit anyway).
  if (g) {
    const series = dims.length === 0 ? [{}] : [...new Map([...groups.values()].map(({ key }) => {
      const { time_dimension: _t, ...rest } = key;
      return [JSON.stringify(rest), rest] as const;
    })).values()];
    if (bucketCount(q.fromTimestamp, q.toTimestamp, g) > MAX_BUCKETS) {
      throw new ValidationError(`time range too large for granularity "${g}" (over ${MAX_BUCKETS} buckets)`);
    }
    const buckets: string[] = [];
    for (let t = bucketStart(q.fromTimestamp, g); t < Date.parse(q.toTimestamp); t = nextBucket(t, g)) buckets.push(new Date(t).toISOString());
    if (series.length * buckets.length <= (q.config?.row_limit ?? 100) || dims.length === 0) {
      for (const sk of series) {
        for (const time_dimension of buckets) {
          const key = { ...sk, time_dimension };
          const k = JSON.stringify(key);
          if (!groups.has(k)) groups.set(k, { key, rows: [] });
        }
      }
    }
  }
  const data: Row[] = [...groups.values()].map(({ key, rows: rs }) => {
    const out: Row = { ...key };
    for (const m of q.metrics) {
      const values = rs.map((r) => def.measures[m.measure]!(r)).filter((v): v is number => v !== null && Number.isFinite(v));
      out[`${m.aggregation}_${m.measure}`] = aggregate(values, m.aggregation, q.config?.bins ?? 10);
    }
    return out;
  });
  const order = q.orderBy?.length
    ? q.orderBy
    : g ? [{ field: "time_dimension", direction: "asc" as const }]
      : [{ field: `${q.metrics[0]!.aggregation}_${q.metrics[0]!.measure}`, direction: "desc" as const }];
  const cmp = (a: unknown, b: unknown) => {
    if (a === b) return 0;
    if (a === null || a === undefined) return 1;
    if (b === null || b === undefined) return -1;
    if (typeof a === "number" && typeof b === "number") return a - b;
    return String(a).localeCompare(String(b));
  };
  data.sort((a, b) => {
    for (const o of order) {
      const c = cmp(a[o.field], b[o.field]);
      if (c !== 0) return o.direction === "asc" ? c : -c;
    }
    return 0;
  });
  return { data: data.slice(0, q.config?.row_limit ?? 100) };
}

// --- API ------------------------------------------------------------------------------

export const metricsV2Api = new Hono<AppEnv>();
metricsV2Api.use("/metrics", requireProject);
metricsV2Api.use("/metrics/query", requireProject);
metricsV2Api.onError((err, c) => {
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  throw err;
});

const fromQueryParam = (s: string | undefined) => {
  if (!s) throw new ValidationError("query parameter is required");
  return parseQuery(JSON.parse(s));
};

// Langfuse: GET /api/public/v2/metrics?query=…
metricsV2Api.get("/metrics", async (c) => c.json(await runMetricsQuery(c.env, projectOf(c), fromQueryParam(c.req.query("query")))));
// gatelane: /v1/metrics/query
metricsV2Api.get("/metrics/query", async (c) => c.json(await runMetricsQuery(c.env, projectOf(c), fromQueryParam(c.req.query("query")))));
metricsV2Api.post("/metrics/query", async (c) => c.json(await runMetricsQuery(c.env, projectOf(c), parseQuery(await c.req.json()))));
