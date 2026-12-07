import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { mapOtlpTraces, normalizeId } from "../../apps/worker/src/otlp.js";
import { buildTree } from "../../apps/worker/src/tracing-store.js";
import { createD1 } from "../helpers/d1-sqlite.js";
import { decodeOtlpTraceRequest } from "../../apps/worker/src/otlp-protobuf.js";
import { context as otelContext, trace as otelTrace, SpanStatusCode } from "@opentelemetry/api";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");

let env: Record<string, unknown>;

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS),
    CAPTURES: { put: async () => undefined },
    GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: TOKEN,
  };
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const req = new Request(`http://local${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await worker.fetch(req, env as never, {} as never);
  return { status: res.status, json: (await res.json()) as Json };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;
type Item = Record<string, Json>;

const ns = (iso: string) => String(BigInt(Date.parse(iso)) * 1_000_000n);

describe("auth", () => {
  it("rejects missing or wrong tokens", async () => {
    expect((await call("GET", "/v1/traces", undefined, { Authorization: "" })).status).toBe(401);
    expect((await call("GET", "/v1/traces", undefined, { Authorization: "Bearer nope" })).status).toBe(401);
  });

  it("accepts Basic auth with the token as password (Langfuse-style)", async () => {
    const basic = `Basic ${btoa(`pk-lf-anything:${TOKEN}`)}`;
    expect((await call("GET", "/v1/traces", undefined, { Authorization: basic })).status).toBe(200);
  });
});

describe("POST /v1/ingestion", () => {
  it("creates a trace with nested observations, merges updates, and returns 207", async () => {
    const res = await call("POST", "/v1/ingestion", {
      batch: [
        { id: "e3", type: "generation-create", timestamp: "2026-12-01T00:00:01.000Z", body: {
          id: "gen-1", traceId: "t-1", parentObservationId: "span-1", name: "chat", model: "gpt-5",
          startTime: "2026-12-01T00:00:01.000Z", input: [{ role: "user", content: "hi" }],
          usage: { input: 10, output: 5 }, costDetails: { total: 0.002 },
        } },
        { id: "e1", type: "trace-create", timestamp: "2026-12-01T00:00:00.000Z", body: {
          id: "t-1", name: "agent-run", userId: "u-1", sessionId: "s-1", tags: ["prod"],
        } },
        { id: "e2", type: "span-create", body: {
          id: "span-1", traceId: "t-1", name: "plan", startTime: "2026-12-01T00:00:00.500Z",
        } },
        { id: "e4", type: "generation-update", body: {
          id: "gen-1", traceId: "t-1", endTime: "2026-12-01T00:00:03.000Z", output: "hello",
        } },
        { id: "e5", type: "score-create", body: { traceId: "t-1", name: "helpfulness", value: 0.9 } },
        { id: "bad", type: "nope", body: {} },
      ],
    });
    expect(res.status).toBe(207);
    expect(res.json.successes).toHaveLength(5);
    expect(res.json.errors).toEqual([{ id: "bad", status: 400, message: 'unknown event type "nope"' }]);

    const t = (await call("GET", "/v1/traces/t-1")).json;
    expect(t).toMatchObject({ name: "agent-run", userId: "u-1", sessionId: "s-1", tags: ["prod"] });
    expect(t.tree).toHaveLength(1);
    expect(t.tree[0].id).toBe("span-1");
    const gen = t.tree[0].children[0];
    expect(gen).toMatchObject({
      id: "gen-1", type: "generation", model: "gpt-5", output: "hello", latencyMs: 2000,
      usage: { input: 10, output: 5, total: 15 }, costUsd: 0.002,
      input: [{ role: "user", content: "hi" }],
    });
    expect(t.scores[0]).toMatchObject({ name: "helpfulness", value: 0.9, dataType: "NUMERIC" });

    const list = (await call("GET", "/v1/traces?userId=u-1&tags=prod")).json.traces;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ observationCount: 2, costUsd: 0.002, usage: { input: 10, output: 5 } });
    expect((await call("GET", "/v1/traces?tags=other")).json.traces).toHaveLength(0);
  });

  it("is idempotent for repeated events", async () => {
    const batch = [{ type: "trace-create", body: { id: "t-2", name: "x", tags: ["a"] } }];
    await call("POST", "/v1/ingestion", { batch });
    await call("POST", "/v1/ingestion", { batch });
    const list = (await call("GET", "/v1/traces")).json.traces;
    expect(list).toHaveLength(1);
    expect(list[0].tags).toEqual(["a"]);
  });

  it("rejects a non-array batch", async () => {
    expect((await call("POST", "/v1/ingestion", { batch: {} })).status).toBe(400);
  });
});

describe("sessions and scores", () => {
  it("groups traces into sessions and validates score types", async () => {
    await call("POST", "/v1/ingestion", {
      batch: [
        { type: "trace-create", body: { id: "a", sessionId: "s", userId: "u", timestamp: "2026-12-01T00:00:00Z" } },
        { type: "trace-create", body: { id: "b", sessionId: "s", userId: "u", timestamp: "2026-12-01T00:01:00Z" } },
        { type: "trace-create", body: { id: "c", timestamp: "2026-12-01T00:02:00Z" } },
      ],
    });
    const sessions = (await call("GET", "/v1/sessions")).json.sessions;
    expect(sessions).toEqual([
      { id: "s", traceCount: 2, firstAt: "2026-12-01T00:00:00.000Z", lastAt: "2026-12-01T00:01:00.000Z", userIds: ["u"] },
    ]);
    expect((await call("GET", "/v1/sessions/s")).json.traces.map((t: Item) => t.id)).toEqual(["a", "b"]);
    expect((await call("GET", "/v1/sessions/missing")).status).toBe(404);

    expect((await call("POST", "/v1/scores", { traceId: "a", name: "thumbs", value: true })).status).toBe(201);
    expect((await call("POST", "/v1/scores", { traceId: "a", name: "label", value: "good" })).status).toBe(201);
    expect((await call("POST", "/v1/scores", { sessionId: "s", name: "csat", value: 4 })).status).toBe(201);
    expect((await call("POST", "/v1/scores", { name: "orphan", value: 1 })).status).toBe(400);
    expect((await call("POST", "/v1/scores", { traceId: "a", name: "n", value: "x", dataType: "NUMERIC" })).status).toBe(400);

    const scores = (await call("GET", "/v1/scores?traceId=a")).json.scores;
    const byName = Object.fromEntries(scores.map((s: Item) => [s.name, s]));
    expect(byName.thumbs).toMatchObject({ value: 1, dataType: "BOOLEAN" });
    expect(byName.label).toMatchObject({ value: "good", dataType: "CATEGORICAL" });
    expect((await call("GET", "/v1/sessions/s")).json.scores[0]).toMatchObject({ name: "csat", value: 4 });
  });
});

describe("OTLP", () => {
  const traceId = "0af7651916cd43dd8448eb211c80319c";
  const otlpBody = {
    resourceSpans: [{
      resource: { attributes: [
        { key: "service.name", value: { stringValue: "my-agent" } },
        { key: "deployment.environment", value: { stringValue: "staging" } },
      ] },
      scopeSpans: [{
        scope: { name: "openai-instrumentation" },
        spans: [
          {
            traceId, spanId: "b7ad6b7169203331", name: "agent.run",
            startTimeUnixNano: ns("2026-12-02T10:00:00.000Z"), endTimeUnixNano: ns("2026-12-02T10:00:05.000Z"),
            attributes: [
              { key: "langfuse.session.id", value: { stringValue: "sess-9" } },
              { key: "user.id", value: { stringValue: "alice" } },
              { key: "langfuse.trace.tags", value: { arrayValue: { values: [{ stringValue: "beta" }] } } },
              { key: "input.value", value: { stringValue: "{\"q\":\"weather?\"}" } },
              { key: "custom.flag", value: { boolValue: true } },
            ],
          },
          {
            traceId, spanId: "00f067aa0ba902b7", parentSpanId: "b7ad6b7169203331", name: "chat gpt-5",
            startTimeUnixNano: ns("2026-12-02T10:00:01.000Z"), endTimeUnixNano: ns("2026-12-02T10:00:02.500Z"),
            attributes: [
              { key: "gen_ai.request.model", value: { stringValue: "gpt-5" } },
              { key: "gen_ai.request.temperature", value: { doubleValue: 0.2 } },
              { key: "gen_ai.usage.input_tokens", value: { intValue: "120" } },
              { key: "gen_ai.usage.output_tokens", value: { intValue: 30 } },
            ],
            events: [
              { name: "gen_ai.prompt", attributes: [{ key: "gen_ai.content", value: { stringValue: "weather?" } }] },
              { name: "gen_ai.completion", attributes: [{ key: "gen_ai.content", value: { stringValue: "sunny" } }] },
            ],
          },
          {
            traceId, spanId: "1111111111111111", parentSpanId: "b7ad6b7169203331", name: "get_weather",
            startTimeUnixNano: ns("2026-12-02T10:00:03.000Z"), endTimeUnixNano: ns("2026-12-02T10:00:04.000Z"),
            attributes: [{ key: "openinference.span.kind", value: { stringValue: "TOOL" } }],
            status: { code: 2, message: "timeout" },
          },
        ],
      }],
    }],
  };

  it("maps GenAI / Langfuse / OpenInference attributes", () => {
    const { traces, observations } = mapOtlpTraces(otlpBody);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({
      id: traceId, name: "agent.run", sessionId: "sess-9", userId: "alice", tags: ["beta"],
      environment: "staging", input: { q: "weather?" }, timestamp: "2026-12-02T10:00:00.000Z",
    });
    const [root, gen, tool] = observations;
    expect(root).toMatchObject({ type: "span", parentObservationId: null });
    expect(root!.metadata).toMatchObject({
      attributes: { "custom.flag": true },
      resourceAttributes: { "service.name": "my-agent" },
    });
    expect(gen).toMatchObject({
      type: "generation", model: "gpt-5", tokensIn: 120, tokensOut: 30,
      modelParameters: { temperature: 0.2 }, input: "weather?", output: "sunny",
    });
    expect(tool).toMatchObject({ type: "tool", level: "ERROR", statusMessage: "timeout" });
  });

  it("ingests over HTTP and serves the tree, sessions and metrics", async () => {
    const res = await call("POST", "/v1/otel/v1/traces", otlpBody);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ partialSuccess: {} });

    const t = (await call("GET", `/v1/traces/${traceId}`)).json;
    expect(t.tree).toHaveLength(1);
    expect(t.tree[0].children.map((c: Item) => c.name)).toEqual(["chat gpt-5", "get_weather"]);

    const list = (await call("GET", "/v1/traces?sessionId=sess-9")).json.traces;
    expect(list[0]).toMatchObject({ errorCount: 1, latencyMs: 5000, observationCount: 3 });

    const rows = (await call("GET", "/v1/metrics/daily?since=2026-12-01T00:00:00Z")).json.rows;
    expect(rows).toEqual([
      expect.objectContaining({
        date: "2026-12-02", model: "gpt-5", count: 1, tokensIn: 120, tokensOut: 30,
        latencyMs: { avg: 1500, p50: 1500, p95: 1500 },
      }),
    ]);
  });

  it("maps GenAI tool-call arguments and result to tool input and output", () => {
    const { observations } = mapOtlpTraces({
      resourceSpans: [{ scopeSpans: [{ spans: [{
        traceId, spanId: "2222222222222222", name: "execute_tool get_weather",
        startTimeUnixNano: ns("2026-12-02T10:00:00.000Z"),
        attributes: [
          { key: "gen_ai.operation.name", value: { stringValue: "execute_tool" } },
          { key: "gen_ai.tool.name", value: { stringValue: "get_weather" } },
          { key: "gen_ai.tool.call.arguments", value: { stringValue: "{\"city\":\"Taipei\"}" } },
          { key: "gen_ai.tool.call.result", value: { stringValue: "{\"temp\":21}" } },
        ],
      }] }] }],
    });
    expect(observations[0]).toMatchObject({ type: "tool", input: { city: "Taipei" }, output: { temp: 21 } });
    expect(observations[0]!.metadata).toMatchObject({ attributes: { "gen_ai.tool.name": "get_weather" } });
    expect(observations[0]!.metadata!.attributes).not.toHaveProperty("gen_ai.tool.call.arguments");
  });

  it("splits cache and reasoning tokens into usage details and maps more conventions", () => {
    const span = (id: string, attributes: Array<{ key: string; value: Record<string, unknown> }>, extra: Record<string, unknown> = {}) => ({
      traceId, spanId: id, name: `span-${id}`, attributes, ...extra,
    });
    const sv = (v: string) => ({ stringValue: v });
    const iv = (v: number) => ({ intValue: String(v) });
    const { traces, observations } = mapOtlpTraces({
      resourceSpans: [{ scopeSpans: [{ scope: { name: "my.scope", version: "1.2" }, spans: [
        span("4444444444444444", [
          { key: "gen_ai.request.model", value: sv("claude-sonnet-4-5") },
          { key: "gen_ai.usage.input_tokens", value: iv(18000) },
          { key: "gen_ai.usage.cache_read.input_tokens", value: iv(17000) },
          { key: "gen_ai.usage.output_tokens", value: iv(500) },
          { key: "gen_ai.usage.reasoning.output_tokens", value: iv(200) },
          { key: "gen_ai.conversation.id", value: sv("conv-1") },
          { key: "langfuse.prompt.name", value: sv("support-answer") },
          { key: "langfuse.prompt.version", value: iv(3) },
          { key: "gen_ai.request.seed", value: iv(7) },
        ], { startTimeUnixNano: ns("2026-12-02T10:00:00.000Z") }),
        span("5555555555555555", [
          { key: "langfuse.observation.type", value: sv("evaluator") },
          { key: "langfuse.observation.usage_details", value: sv('{"input": 10, "output": 4, "output_audio": 2}') },
          { key: "langfuse.observation.cost_details", value: sv('{"input": 0.001, "output": 0.002}') },
          { key: "mlflow.spanInputs", value: sv('{"q": 1}') },
          { key: "mlflow.spanOutputs", value: sv("ok") },
          { key: "llm.invocation_parameters", value: sv('{"temperature": 0.5}') },
        ], { endTimeUnixNano: ns("2026-12-02T10:00:05.000Z") }),
      ] }] }],
    });
    const [gen, ev] = observations;
    expect(gen).toMatchObject({
      type: "generation", tokensIn: 18000, tokensOut: 500,
      usageDetails: { input: 1000, input_cache_read: 17000, output: 300, output_reasoning: 200, total: 18500 },
      promptName: "support-answer", promptVersion: 3, modelParameters: { seed: 7 },
    });
    expect(gen!.metadata).toMatchObject({ scope: { name: "my.scope", version: "1.2" } });
    expect(gen!.metadata).not.toHaveProperty("attributes");
    expect(traces[0]).toMatchObject({ sessionId: "conv-1" });

    expect(ev).toMatchObject({
      type: "evaluator", tokensIn: 10, tokensOut: 6, usageDetails: { input: 10, output: 4, output_audio: 2, total: 16 },
      costUsd: 0.003, input: { q: 1 }, output: "ok", modelParameters: { temperature: 0.5 },
      // Missing start time is filled from the end time.
      startTime: "2026-12-02T10:00:05.000Z", endTime: "2026-12-02T10:00:05.000Z",
    });
    expect(ev!.costDetails!.total).toBeCloseTo(0.003);
  });

  it("stores usage and cost details from the ingestion API, including the OpenAI usage schema", async () => {
    await call("POST", "/v1/ingestion", { batch: [
      { id: "u1", type: "generation-create", body: { id: "g-openai", traceId: "t-u", model: "gpt-4o", startTime: "2026-12-01T00:00:00.000Z",
        usage: { prompt_tokens: 1000, completion_tokens: 300, total_tokens: 1300, prompt_tokens_details: { cached_tokens: 800 }, completion_tokens_details: { reasoning_tokens: 100 } } } },
      { id: "u2", type: "generation-create", body: { id: "g-flat", traceId: "t-u", model: "custom", startTime: "2026-12-01T00:00:01.000Z",
        usageDetails: { input: 5, output: 7 }, costDetails: { input: 0.01, output: 0.02, total: 0.05 } } },
    ] });
    const obs = (await call("GET", "/v1/traces/t-u")).json.observations as Json[];
    const oa = obs.find((o) => o.id === "g-openai");
    expect(oa.usageDetails).toEqual({ input: 200, input_cached_tokens: 800, output: 200, output_reasoning_tokens: 100, total: 1300 });
    expect(oa.usage).toMatchObject({ input: 1000, output: 300 });
    const flat = obs.find((o) => o.id === "g-flat");
    expect(flat).toMatchObject({ usageDetails: { input: 5, output: 7, total: 12 }, costDetails: { total: 0.05 }, costUsd: 0.05 });
  });

  it("classifies NeMo Guardrails rail spans as guardrail observations", () => {
    const { observations } = mapOtlpTraces({
      resourceSpans: [{ scopeSpans: [{ spans: [{
        traceId, spanId: "3333333333333333", name: "guardrails.rail",
        startTimeUnixNano: ns("2026-12-02T10:00:00.000Z"),
        attributes: [
          { key: "rail.type", value: { stringValue: "input" } },
          { key: "rail.name", value: { stringValue: "self check input" } },
          { key: "rail.stop", value: { boolValue: true } },
        ],
      }] }] }],
    });
    expect(observations[0]).toMatchObject({ type: "guardrail" });
    expect(observations[0]!.metadata).toMatchObject({ attributes: { "rail.name": "self check input", "rail.stop": true } });
  });

});

describe("OTLP protobuf (official OTel serializer)", () => {
  /** Spans produced by the real OTel SDK, encoded with the same serializer the protobuf exporter uses. */
  function exportBytes(): Uint8Array {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      resource: resourceFromAttributes({ "service.name": "chat-app", "deployment.environment": "prod" }),
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    const tracer = provider.getTracer("langfuse-sdk", "5.0.0");
    const root = tracer.startSpan("handle-request", {
      attributes: {
        "langfuse.trace.name": "support-chat",
        "langfuse.user.id": "u-9",
        "langfuse.session.id": "s-9",
        "langfuse.trace.tags": ["beta", "eu"],
        "langfuse.observation.input": JSON.stringify({ q: "refund?" }),
      },
    });
    const gen = tracer.startSpan(
      "llm-call",
      {
        attributes: {
          "langfuse.observation.type": "generation",
          "gen_ai.request.model": "gpt-4o",
          "gen_ai.usage.input_tokens": 1000,
          "gen_ai.usage.output_tokens": 200,
          "gen_ai.request.temperature": 0.2,
          "langfuse.observation.output": "Refunds take 5 days.",
        },
      },
      otelTrace.setSpan(otelContext.active(), root),
    );
    gen.setStatus({ code: SpanStatusCode.ERROR, message: "rate limited" });
    gen.end();
    root.end();
    return ProtobufTraceSerializer.serializeRequest(exporter.getFinishedSpans())!;
  }

  async function post(path: string, body: Uint8Array, headers: Record<string, string> = {}) {
    const res = await worker.fetch(
      new Request(`http://local${path}`, {
        method: "POST",
        headers: { Authorization: `Basic ${btoa(`pk-lf-1:${TOKEN}`)}`, "content-type": "application/x-protobuf", ...headers },
        body,
      }),
      env as never,
      {} as never,
    );
    return res;
  }

  it("decodes spans into the same trace model as OTLP/JSON", () => {
    const decoded = decodeOtlpTraceRequest(exportBytes());
    const { traces, observations } = mapOtlpTraces(decoded);
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ name: "support-chat", userId: "u-9", sessionId: "s-9", tags: ["beta", "eu"] });
    const gen = observations.find((o) => o.type === "generation")!;
    const root = observations.find((o) => o.type !== "generation")!;
    expect(gen).toMatchObject({ model: "gpt-4o", output: "Refunds take 5 days.", level: "ERROR", statusMessage: "rate limited" });
    expect(gen.parentObservationId).toBe(root.id);
    expect(gen.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(gen).toMatchObject({ tokensIn: 1000, tokensOut: 200 });
    expect(gen.modelParameters).toMatchObject({ temperature: 0.2 });
    expect(root.input).toEqual({ q: "refund?" });
  });

  it("accepts protobuf at the Langfuse path with Basic auth and replies in protobuf", async () => {
    const res = await post("/api/public/otel/v1/traces", exportBytes(), { "x-langfuse-ingestion-version": "4" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/x-protobuf");
    expect((await res.arrayBuffer()).byteLength).toBe(0);

    const list = await call("GET", "/v1/traces");
    expect(list.json.traces).toHaveLength(1);
    const detail = await call("GET", `/v1/traces/${list.json.traces[0].id}`);
    expect(detail.json.observations).toHaveLength(2);
    // cost inferred from tokens (gpt-4o in the built-in price table)
    expect(list.json.traces[0].costUsd).toBeGreaterThan(0);
  });

  it("accepts gzip-compressed protobuf at /v1/otel/v1/traces", async () => {
    const gz = new Uint8Array(await new Response(new Blob([exportBytes()]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
    const res = await post("/v1/otel/v1/traces", gz, { "content-encoding": "gzip" });
    expect(res.status).toBe(200);
    expect((await call("GET", "/v1/traces")).json.traces).toHaveLength(1);
  });

  it("requires auth on the Langfuse path and rejects malformed protobuf", async () => {
    const unauth = await post("/api/public/otel/v1/traces", exportBytes(), { Authorization: "Basic " + btoa("pk:wrong") });
    expect(unauth.status).toBe(401);
    const bad = await post("/api/public/otel/v1/traces", new Uint8Array([0x0a, 0xff, 0x01]));
    expect(bad.status).toBe(400);
  });

  it("skips unknown fields", () => {
    // field 15 (varint) at the top level, then a valid empty resourceSpans
    const decoded = decodeOtlpTraceRequest(new Uint8Array([0x78, 0x01, 0x0a, 0x00]));
    expect(decoded.resourceSpans).toHaveLength(1);
  });
});

describe("helpers", () => {
  it("normalizes base64 ids to hex", () => {
    expect(normalizeId("CvdlGRbNQ92ESOshHIAxnA==")).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(normalizeId("B7AD6B7169203331")).toBe("b7ad6b7169203331");
  });

  it("treats observations with a missing parent as roots", () => {
    const tree = buildTree([
      { id: "a", parentObservationId: "missing" },
      { id: "b", parentObservationId: "a" },
    ]);
    expect(tree.map((n) => n.id)).toEqual(["a"]);
    expect(tree[0]!.children.map((n) => n.id)).toEqual(["b"]);
  });
});
