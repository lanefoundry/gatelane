/**
 * OTLP/HTTP JSON trace payload → gatelane traces + observations.
 *
 * Understands three attribute dialects so common instrumentations work
 * without changes:
 * - OpenTelemetry GenAI semantic conventions (`gen_ai.*`)
 * - Langfuse's own OTel attributes (`langfuse.*`), so a Langfuse OTel setup
 *   can point at gatelane by changing only the endpoint
 * - OpenInference (`openinference.span.kind`, `input.value`, `llm.*`)
 * plus gatelane's own export (`gatelane.span_kind`).
 */
import type { Level, ObservationInput, ObservationType, TraceInput } from "./tracing-store.js";
import { USAGE_ATTRIBUTE_KEYS, finalizeUsage, normalizeCost, usageFromOtelAttributes } from "./usage.js";
import { LEVELS, OBSERVATION_TYPES } from "./tracing-store.js";

// --- OTLP JSON shapes (subset) ----------------------------------------------

interface AnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
  bytesValue?: string;
}
interface KeyValue { key: string; value?: AnyValue }
interface OtlpEvent { name?: string; timeUnixNano?: string | number; attributes?: KeyValue[] }
interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: KeyValue[];
  events?: OtlpEvent[];
  status?: { code?: number | string; message?: string };
}
export interface OtlpTraceRequest {
  resourceSpans?: Array<{
    resource?: { attributes?: KeyValue[] };
    scopeSpans?: Array<{ scope?: { name?: string; version?: string }; spans?: OtlpSpan[] }>;
  }>;
}

export interface OtlpMapResult {
  traces: TraceInput[];
  observations: ObservationInput[];
}

// --- helpers -----------------------------------------------------------------

function anyValue(v: AnyValue | undefined): unknown {
  if (!v) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(anyValue);
  if (v.kvlistValue) return attrsToObject(v.kvlistValue.values);
  if (v.bytesValue !== undefined) return v.bytesValue;
  return null;
}

function attrsToObject(kvs: KeyValue[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of kvs ?? []) out[kv.key] = anyValue(kv.value);
  return out;
}

/** OTLP/JSON ids are hex; some exporters send base64. Normalize to lowercase hex. */
export function normalizeId(id: string | undefined): string | undefined {
  if (!id) return undefined;
  if (/^[0-9a-fA-F]+$/.test(id) && (id.length === 32 || id.length === 16)) return id.toLowerCase();
  try {
    const bin = atob(id);
    if (bin.length === 16 || bin.length === 8) {
      return [...bin].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // not base64
  }
  return id;
}

function nanosToIso(n: string | number | undefined): string | undefined {
  if (n === undefined || n === null || n === "" || n === 0 || n === "0") return undefined;
  try {
    return new Date(Number(BigInt(n) / 1_000_000n)).toISOString();
  } catch {
    return undefined;
  }
}

/** Values that look like JSON (objects, arrays) are parsed back; others kept as strings. */
function maybeJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if ((s.startsWith("{") && s.endsWith("}")) || (s.startsWith("[") && s.endsWith("]"))) {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

function str(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  return String(v);
}

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function first(attrs: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) if (attrs[k] !== undefined && attrs[k] !== null && attrs[k] !== "") return attrs[k];
  return undefined;
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function toTags(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (Array.isArray(v)) return v.map(String);
  const parsed = maybeJson(v);
  if (Array.isArray(parsed)) return parsed.map(String);
  return String(v).split(",").map((s) => s.trim()).filter(Boolean);
}

/** Collect `<prefix>.<key>` attributes into an object. */
function prefixed(attrs: Record<string, unknown>, prefix: string): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {};
  let found = false;
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith(prefix)) {
      out[k.slice(prefix.length)] = maybeJson(v);
      found = true;
    }
  }
  return found ? out : undefined;
}

const GATELANE_KIND: Record<string, ObservationType> = {
  llm: "generation",
  tool: "tool",
  agent: "agent",
  retriever: "retriever",
  guardrail: "guardrail",
};

const OPENINFERENCE_KIND: Record<string, ObservationType> = {
  LLM: "generation",
  TOOL: "tool",
  AGENT: "agent",
  RETRIEVER: "retriever",
  CHAIN: "chain",
  EMBEDDING: "embedding",
  GUARDRAIL: "guardrail",
  RERANKER: "retriever",
};

const MODEL_KEYS = ["langfuse.observation.model.name", "gen_ai.response.model", "gen_ai.request.model", "llm.model_name", "model"];
const INPUT_KEYS = ["langfuse.observation.input", "gen_ai.prompt", "gen_ai.input.messages", "input.value", "mlflow.spanInputs", "gen_ai.tool.call.arguments"];
const OUTPUT_KEYS = ["langfuse.observation.output", "gen_ai.completion", "gen_ai.output.messages", "output.value", "mlflow.spanOutputs", "gen_ai.tool.call.result"];
const SESSION_KEYS = ["langfuse.session.id", "session.id", "gen_ai.conversation.id"];
const PROMPT_NAME_KEYS = ["langfuse.observation.prompt.name", "langfuse.prompt.name"];
const PROMPT_VERSION_KEYS = ["langfuse.observation.prompt.version", "langfuse.prompt.version"];
/** `gen_ai.request.<param>` attributes collected as model parameters. */
const REQUEST_PARAMS = [
  "temperature", "max_tokens", "top_p", "top_k", "frequency_penalty", "presence_penalty", "stop_sequences", "seed", "choice.count",
];

function observationType(attrs: Record<string, unknown>, spanName: string | undefined): ObservationType {
  const explicit = str(attrs["langfuse.observation.type"]);
  if (explicit && (OBSERVATION_TYPES as string[]).includes(explicit)) return explicit as ObservationType;
  const gk = str(attrs["gatelane.span_kind"]);
  if (gk && GATELANE_KIND[gk]) return GATELANE_KIND[gk];
  const oi = str(attrs["openinference.span.kind"]);
  if (oi && OPENINFERENCE_KIND[oi.toUpperCase()]) return OPENINFERENCE_KIND[oi.toUpperCase()]!;
  // NeMo Guardrails: guardrails.rail spans carry rail.type / rail.name / rail.stop / rail.decisions.
  if (spanName === "guardrails.rail" || attrs["rail.type"] !== undefined) return "guardrail";
  const op = str(attrs["gen_ai.operation.name"]);
  if (op === "execute_tool") return "tool";
  if (op === "invoke_agent" || op === "create_agent") return "agent";
  if (op === "embeddings") return "embedding";
  if (first(attrs, MODEL_KEYS) !== undefined) return "generation";
  return "span";
}

/** Prompt/completion content carried as span events (older GenAI semconv). */
function contentFromEvents(events: OtlpEvent[] | undefined): { input?: unknown; output?: unknown } {
  const inputs: unknown[] = [];
  const outputs: unknown[] = [];
  for (const ev of events ?? []) {
    const a = attrsToObject(ev.attributes);
    const content = maybeJson(first(a, ["gen_ai.content", "gen_ai.prompt", "gen_ai.completion", "content", "body"]));
    if (content === undefined) continue;
    const name = ev.name ?? "";
    if (name === "gen_ai.completion" || name === "gen_ai.choice" || name.endsWith(".assistant.message")) {
      outputs.push(content);
    } else if (name.startsWith("gen_ai.")) {
      inputs.push(content);
    }
  }
  return {
    input: inputs.length === 0 ? undefined : inputs.length === 1 ? inputs[0] : inputs,
    output: outputs.length === 0 ? undefined : outputs.length === 1 ? outputs[0] : outputs,
  };
}

/** Attribute keys consumed by the mapping; everything else goes to metadata.attributes. */
const CONSUMED = new Set([
  ...MODEL_KEYS, ...INPUT_KEYS, ...OUTPUT_KEYS, ...SESSION_KEYS, ...PROMPT_NAME_KEYS, ...PROMPT_VERSION_KEYS,
  ...USAGE_ATTRIBUTE_KEYS,
  ...REQUEST_PARAMS.map((p) => `gen_ai.request.${p}`),
  "langfuse.observation.type", "gatelane.span_kind", "openinference.span.kind",
  "gen_ai.usage.cost", "langfuse.observation.cost",
  "langfuse.observation.usage_details", "langfuse.observation.cost_details",
  "langfuse.observation.level", "langfuse.observation.status_message",
  "langfuse.observation.completion_start_time", "langfuse.observation.model.parameters",
  "llm.invocation_parameters",
  "langfuse.trace.name", "langfuse.user.id", "user.id", "enduser.id",
  "langfuse.trace.tags", "langfuse.trace.input", "langfuse.trace.output", "langfuse.trace.public",
  "langfuse.release", "langfuse.version", "langfuse.environment", "deployment.environment",
  "deployment.environment.name",
  "gatelane.span_id", "gatelane.parent_span_id", "gatelane.latency_ms",
]);

function isConsumed(key: string): boolean {
  return (
    CONSUMED.has(key) ||
    key.startsWith("llm.invocation_parameters.") ||
    key.startsWith("langfuse.trace.metadata.") ||
    key.startsWith("langfuse.observation.metadata.") ||
    key.startsWith("langfuse.metadata.")
  );
}

// --- mapping -----------------------------------------------------------------

export function mapOtlpTraces(body: OtlpTraceRequest): OtlpMapResult {
  const traces = new Map<string, TraceInput>();
  const observations: ObservationInput[] = [];

  const mergeTrace = (t: TraceInput) => {
    const prev = traces.get(t.id);
    if (!prev) {
      traces.set(t.id, t);
      return;
    }
    const merged: TraceInput = { ...prev };
    for (const [k, v] of Object.entries(t) as Array<[keyof TraceInput, unknown]>) {
      if (v === undefined) continue;
      if (k === "tags") merged.tags = [...new Set([...(prev.tags ?? []), ...(v as string[])])];
      else if (k === "metadata") merged.metadata = { ...(prev.metadata ?? {}), ...(v as Record<string, unknown>) };
      else if (k === "timestamp") {
        // Earliest span start is the trace timestamp.
        if (!prev.timestamp || (v as string) < prev.timestamp) merged.timestamp = v as string;
      } else (merged as unknown as Record<string, unknown>)[k] = v;
    }
    traces.set(t.id, merged);
  };

  const isObj = (v: unknown): boolean => !!v && typeof v === "object";
  const list = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v.filter(isObj) : []);
  for (const rs of list(body?.resourceSpans)) {
    const resource = attrsToObject(rs.resource?.attributes);
    const resEnv = str(first(resource, ["langfuse.environment", "deployment.environment.name", "deployment.environment"]));
    const resRelease = str(first(resource, ["langfuse.release", "service.version"]));

    for (const ss of list(rs.scopeSpans)) {
      for (const span of list(ss.spans)) {
        const traceId = normalizeId(span.traceId);
        const spanId = normalizeId(span.spanId);
        if (!traceId || !spanId) continue;
        const parentId = normalizeId(span.parentSpanId);
        const attrs = attrsToObject(span.attributes);
        // Langfuse fills a missing start or end from the other; both missing → ingest time.
        const rawStart = nanosToIso(span.startTimeUnixNano);
        const rawEnd = nanosToIso(span.endTimeUnixNano);
        const startTime = rawStart ?? rawEnd ?? new Date().toISOString();
        const endTime = rawEnd ?? (rawStart ? undefined : startTime);
        const environment = str(first(attrs, ["langfuse.environment", "deployment.environment.name", "deployment.environment"])) ?? resEnv;

        const fromEvents = contentFromEvents(span.events);
        const input = maybeJson(first(attrs, INPUT_KEYS)) ?? fromEvents.input;
        const output = maybeJson(first(attrs, OUTPUT_KEYS)) ?? fromEvents.output;

        const statusCode = span.status?.code;
        const isError = statusCode === 2 || statusCode === "STATUS_CODE_ERROR";
        // An unknown level attribute falls back to the status-derived level instead of dropping the span.
        const rawLevel = str(attrs["langfuse.observation.level"])?.toUpperCase() as Level | undefined;
        const explicitLevel = rawLevel && LEVELS.includes(rawLevel) ? rawLevel : undefined;

        const modelParams =
          asObject(maybeJson(attrs["langfuse.observation.model.parameters"])) ??
          asObject(maybeJson(attrs["llm.invocation_parameters"])) ??
          prefixed(attrs, "llm.invocation_parameters.") ??
          (() => {
            const p: Record<string, unknown> = {};
            for (const k of REQUEST_PARAMS) if (attrs[`gen_ai.request.${k}`] !== undefined) p[k] = attrs[`gen_ai.request.${k}`];
            return Object.keys(p).length ? p : undefined;
          })();

        // Usage: explicit Langfuse buckets win; otherwise derive from GenAI / OpenInference counts.
        const explicitUsage = asObject(maybeJson(attrs["langfuse.observation.usage_details"]));
        const usage = explicitUsage ? finalizeUsage(explicitUsage) : usageFromOtelAttributes((keys) => first(attrs, keys));
        const cost = normalizeCost(asObject(maybeJson(attrs["langfuse.observation.cost_details"])));
        const flatCost = num(first(attrs, ["langfuse.observation.cost", "gen_ai.usage.cost"]));

        // Metadata layout follows Langfuse: langfuse.*.metadata.* at the top level,
        // unmapped span attributes under `attributes`, resource attributes under
        // `resourceAttributes`, the instrumentation scope under `scope`.
        const unmapped: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(attrs)) if (!isConsumed(k)) unmapped[k] = v;
        const metadata: Record<string, unknown> = {
          ...prefixed(attrs, "langfuse.observation.metadata."),
          ...(Object.keys(unmapped).length ? { attributes: unmapped } : {}),
          ...(Object.keys(resource).length ? { resourceAttributes: resource } : {}),
          ...(ss.scope?.name ? { scope: { name: ss.scope.name, ...(ss.scope.version ? { version: ss.scope.version } : {}) } } : {}),
        };

        observations.push({
          id: spanId,
          traceId,
          parentObservationId: parentId ?? null,
          type: observationType(attrs, span.name),
          name: span.name ?? null,
          startTime,
          endTime: endTime ?? null,
          completionStartTime: str(attrs["langfuse.observation.completion_start_time"]) ?? null,
          model: str(first(attrs, MODEL_KEYS)) ?? null,
          modelParameters: modelParams ?? null,
          input,
          output,
          metadata,
          level: explicitLevel ?? (isError ? "ERROR" : "DEFAULT"),
          statusMessage: str(attrs["langfuse.observation.status_message"]) ?? str(span.status?.message) ?? null,
          tokensIn: usage.tokensIn,
          tokensOut: usage.tokensOut,
          usageDetails: usage.details,
          costDetails: cost.details ?? (flatCost !== undefined ? { total: flatCost } : null),
          costUsd: cost.total ?? flatCost ?? null,
          promptName: str(first(attrs, PROMPT_NAME_KEYS)) ?? null,
          promptVersion: num(first(attrs, PROMPT_VERSION_KEYS)) ?? null,
          environment: environment ?? null,
        });

        // Trace-level attributes may sit on any span; the root span also names the trace.
        const traceMeta = {
          ...prefixed(attrs, "langfuse.trace.metadata."),
          ...prefixed(attrs, "langfuse.metadata."),
        };
        const isRoot = !parentId;
        mergeTrace({
          id: traceId,
          name: str(attrs["langfuse.trace.name"]) ?? (isRoot ? span.name : undefined),
          userId: str(first(attrs, ["langfuse.user.id", "user.id", "enduser.id"])),
          sessionId: str(first(attrs, SESSION_KEYS)),
          tags: toTags(attrs["langfuse.trace.tags"]),
          metadata: Object.keys(traceMeta).length ? traceMeta : undefined,
          input: maybeJson(attrs["langfuse.trace.input"]) ?? (isRoot ? input : undefined),
          output: maybeJson(attrs["langfuse.trace.output"]) ?? (isRoot ? output : undefined),
          release: str(attrs["langfuse.release"]) ?? resRelease,
          version: str(attrs["langfuse.version"]),
          environment,
          timestamp: startTime,
        });
      }
    }
  }

  return { traces: [...traces.values()], observations };
}
