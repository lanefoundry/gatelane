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
import { OBSERVATION_TYPES } from "./tracing-store.js";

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

const MODEL_KEYS = ["langfuse.observation.model.name", "gen_ai.response.model", "gen_ai.request.model", "llm.model_name"];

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

/** Attribute keys consumed by the mapping; everything else goes to metadata. */
const CONSUMED = new Set([
  ...MODEL_KEYS,
  "langfuse.observation.type", "gatelane.span_kind", "openinference.span.kind",
  "langfuse.observation.input", "langfuse.observation.output", "input.value", "output.value",
  "gen_ai.prompt", "gen_ai.completion", "gen_ai.input.messages", "gen_ai.output.messages",
  "gen_ai.tool.call.arguments", "gen_ai.tool.call.result",
  "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt",
  "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion",
  "gen_ai.usage.cost", "langfuse.observation.cost",
  "langfuse.observation.level", "langfuse.observation.status_message",
  "langfuse.observation.prompt.name", "langfuse.observation.prompt.version",
  "langfuse.observation.completion_start_time", "langfuse.observation.model.parameters",
  "gen_ai.request.temperature", "gen_ai.request.max_tokens", "gen_ai.request.top_p",
  "langfuse.trace.name", "langfuse.session.id", "session.id", "langfuse.user.id", "user.id", "enduser.id",
  "langfuse.trace.tags", "langfuse.trace.input", "langfuse.trace.output", "langfuse.trace.public",
  "langfuse.release", "langfuse.version", "langfuse.environment", "deployment.environment",
  "deployment.environment.name",
  "gatelane.span_id", "gatelane.parent_span_id", "gatelane.latency_ms",
]);

function isConsumed(key: string): boolean {
  return (
    CONSUMED.has(key) ||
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

  for (const rs of body.resourceSpans ?? []) {
    const resource = attrsToObject(rs.resource?.attributes);
    const resEnv = str(first(resource, ["langfuse.environment", "deployment.environment.name", "deployment.environment"]));
    const resRelease = str(first(resource, ["langfuse.release", "service.version"]));

    for (const ss of rs.scopeSpans ?? []) {
      for (const span of ss.spans ?? []) {
        const traceId = normalizeId(span.traceId);
        const spanId = normalizeId(span.spanId);
        if (!traceId || !spanId) continue;
        const parentId = normalizeId(span.parentSpanId);
        const attrs = attrsToObject(span.attributes);
        const startTime = nanosToIso(span.startTimeUnixNano) ?? new Date().toISOString();
        const endTime = nanosToIso(span.endTimeUnixNano);
        const environment = str(first(attrs, ["langfuse.environment", "deployment.environment.name", "deployment.environment"])) ?? resEnv;

        const fromEvents = contentFromEvents(span.events);
        const input = maybeJson(
          first(attrs, ["langfuse.observation.input", "input.value", "gen_ai.input.messages", "gen_ai.tool.call.arguments", "gen_ai.prompt"]),
        ) ?? fromEvents.input;
        const output = maybeJson(
          first(attrs, ["langfuse.observation.output", "output.value", "gen_ai.output.messages", "gen_ai.tool.call.result", "gen_ai.completion"]),
        ) ?? fromEvents.output;

        const statusCode = span.status?.code;
        const isError = statusCode === 2 || statusCode === "STATUS_CODE_ERROR";
        const explicitLevel = str(attrs["langfuse.observation.level"]) as Level | undefined;

        const modelParams =
          (maybeJson(attrs["langfuse.observation.model.parameters"]) as Record<string, unknown> | undefined) ??
          (() => {
            const p: Record<string, unknown> = {};
            if (attrs["gen_ai.request.temperature"] !== undefined) p.temperature = attrs["gen_ai.request.temperature"];
            if (attrs["gen_ai.request.max_tokens"] !== undefined) p.max_tokens = attrs["gen_ai.request.max_tokens"];
            if (attrs["gen_ai.request.top_p"] !== undefined) p.top_p = attrs["gen_ai.request.top_p"];
            return Object.keys(p).length ? p : undefined;
          })();

        const metadata: Record<string, unknown> = {
          ...prefixed(attrs, "langfuse.observation.metadata."),
        };
        for (const [k, v] of Object.entries(attrs)) if (!isConsumed(k)) metadata[k] = v;
        if (ss.scope?.name) metadata["otel.scope.name"] = ss.scope.name;
        if (resource["service.name"]) metadata["service.name"] = resource["service.name"];
        metadata["otel.span.name"] = span.name;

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
          tokensIn: num(first(attrs, ["gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt"])) ?? null,
          tokensOut: num(first(attrs, ["gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion"])) ?? null,
          costUsd: num(first(attrs, ["langfuse.observation.cost", "gen_ai.usage.cost"])) ?? null,
          promptName: str(attrs["langfuse.observation.prompt.name"]) ?? null,
          promptVersion: num(attrs["langfuse.observation.prompt.version"]) ?? null,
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
          sessionId: str(first(attrs, ["langfuse.session.id", "session.id"])),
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
