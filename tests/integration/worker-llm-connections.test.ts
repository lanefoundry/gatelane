import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose JSON for assertions
type Json = any;

const TOKEN = "test-token";
const MIGRATIONS = join(__dirname, "../../apps/worker/migrations");
let env: Record<string, unknown> & { DB: ReturnType<typeof createD1> };

beforeEach(() => {
  env = {
    DB: createD1(MIGRATIONS),
    CAPTURES: { put: async () => undefined },
    GATELANE_KV: {},
    GATELANE_CAPTURE_TOKEN: TOKEN,
    GATELANE_ENCRYPTION_KEY: "c".repeat(64),
    GATELANE_JUDGE_PROVIDER: "mock",
  };
});
afterEach(() => vi.restoreAllMocks());

async function raw(method: string, path: string, body?: unknown, auth = `Bearer ${TOKEN}`) {
  return worker.fetch(
    new Request(`http://local${path}`, {
      method,
      headers: { Authorization: auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    {} as never,
  );
}
async function call(method: string, path: string, body?: unknown, auth?: string) {
  const res = await raw(method, path, body, auth);
  const text = await res.text();
  return { status: res.status, json: (text ? JSON.parse(text) : null) as Json };
}
/** Read a playground SSE response into its events. */
async function sse(path: string, body: unknown): Promise<Json[]> {
  const res = await raw("POST", path, body);
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  return (await res.text()).split("\n\n").filter(Boolean).map((b) => JSON.parse(b.replace(/^data: /, "")));
}

type Reply = { status?: number; json?: unknown; sse?: unknown[] };
/** Stub provider endpoints: each request is recorded and answered with the next reply. */
function provider(replies: Reply[]) {
  const sent: { url: string; headers: Record<string, string>; body: Json }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    sent.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body)) });
    const r = replies[Math.min(sent.length - 1, replies.length - 1)]!;
    if (r.sse) {
      const text = r.sse.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
      // Split mid-event to exercise the SSE buffer.
      const chunks = [text.slice(0, 37), text.slice(37)];
      return new Response(new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch)); c.close(); } }), {
        status: 200, headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  });
  return sent;
}

const connect = (body: Record<string, unknown>) => call("PUT", "/v1/llm-connections", body);
const weather = { name: "get_weather", description: "Current weather", parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };

describe("LLM connections API", () => {
  it("upserts on provider, encrypts the key, and matches Langfuse's shape", async () => {
    const key = "gl-canary-fake-key-0001";
    const res = await connect({ provider: "openai-prod", adapter: "openai", secretKey: key, customModels: ["ft:gpt-5-mini:acme"], extraHeaders: { "OpenAI-Organization": "org-x" } });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ provider: "openai-prod", adapter: "openai", displaySecretKey: "...0001", baseURL: null,
      customModels: ["ft:gpt-5-mini:acme"], withDefaultModels: true, extraHeaderKeys: ["OpenAI-Organization"] });
    expect(JSON.stringify(res.json)).not.toContain(key);
    const row = await env.DB.prepare("SELECT secret_enc, extra_headers_enc FROM llm_connections").first<Json>();
    expect(row.secret_enc).toMatch(/^v1:/);
    expect(row.secret_enc + row.extra_headers_enc).not.toContain(key);
    expect(row.extra_headers_enc).not.toContain("org-x");

    const again = await connect({ provider: "openai-prod", adapter: "openai", secretKey: "gl-canary-fake-key-0002", withDefaultModels: false });
    expect(again.json.id).toBe(res.json.id);
    expect(again.json).toMatchObject({ displaySecretKey: "...0002", withDefaultModels: false, customModels: [] });

    // Langfuse SDK path with Basic auth.
    const list = await call("GET", "/api/public/llm-connections", undefined, `Basic ${btoa(`pk:${TOKEN}`)}`);
    expect(list.json).toMatchObject({ meta: { page: 1, totalItems: 1, totalPages: 1 }, data: [{ provider: "openai-prod" }] });
    await connect({ provider: "claude", adapter: "anthropic", secretKey: "gl-canary-fake-key-0003" });
    const models = (await call("GET", "/v1/llm-connections/claude/models")).json.models;
    expect(models).toContain("claude-sonnet-5-5");
    const config = (await call("GET", "/v1/playground/config")).json;
    expect(config.connections.map((c: Json) => c.provider)).toEqual(["claude", "openai-prod"]);

    expect((await call("DELETE", `/api/public/llm-connections/${res.json.id}`)).json).toEqual({ message: "LLM connection deleted" });
    expect((await call("DELETE", `/v1/llm-connections/${res.json.id}`)).status).toBe(404);

    expect((await connect({ provider: "x", adapter: "bedrock", secretKey: "k" })).status).toBe(400);
    expect((await connect({ provider: "x", adapter: "openai" })).status).toBe(400);
    expect((await connect({ provider: "x", adapter: "openai", secretKey: "k", baseURL: "not a url" })).status).toBe(400);
    delete env.GATELANE_ENCRYPTION_KEY;
    expect((await connect({ provider: "x", adapter: "openai", secretKey: "k" })).status).toBe(503);
  });
});

describe("playground with an OpenAI connection", () => {
  beforeEach(async () => {
    await connect({ provider: "oa", adapter: "openai", secretKey: "gl-canary-fake-key-0001", baseURL: "https://llm.example.com/v1" });
  });

  it("sends tools, tool choice and a JSON schema, parses tool calls, and continues the loop", async () => {
    const sent = provider([
      { json: { model: "gpt-5-mini-2026", choices: [{ finish_reason: "tool_calls", message: { content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Taipei\"}" } }] } }],
        usage: { prompt_tokens: 120, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 100 } } } },
      { json: { model: "gpt-5-mini-2026", choices: [{ finish_reason: "stop", message: { content: "{\"summary\":\"Sunny, 25C\"}" } }], usage: { prompt_tokens: 150, completion_tokens: 10 } } },
    ]);
    const first = await call("POST", "/v1/playground/run", {
      provider: "oa", model: "gpt-5-mini", maxTokens: 200, messages: [{ role: "user", content: "Weather in {{city}}?" }], variables: { city: "Taipei" },
      tools: [weather], toolChoice: "required",
    });
    expect(first.status).toBe(200);
    expect(sent[0]!.url).toBe("https://llm.example.com/v1/chat/completions");
    expect(sent[0]!.headers.authorization).toBe("Bearer gl-canary-fake-key-0001");
    expect(sent[0]!.body).toMatchObject({
      model: "gpt-5-mini", max_tokens: 200, tool_choice: "required",
      tools: [{ type: "function", function: { name: "get_weather", parameters: weather.parameters } }],
      messages: [{ role: "user", content: "Weather in Taipei?" }],
    });
    expect(first.json).toMatchObject({ provider: "oa", output: "", finishReason: "tool_calls", toolCalls: [{ id: "call_1", name: "get_weather", arguments: "{\"city\":\"Taipei\"}" }],
      usageDetails: { input: 20, input_cache_read: 100, output: 20 }, tokensIn: 120, tokensOut: 20, traceId: null });
    // gpt-5-mini built-in: input $0.25, cached $0.025, output $2 per 1M.
    expect(first.json.costUsd).toBeCloseTo((20 * 0.25 + 100 * 0.025 + 20 * 2) / 1e6, 12);

    const second = await call("POST", "/v1/playground/run", {
      provider: "oa", model: "gpt-5-mini",
      messages: [
        { role: "user", content: "Weather in Taipei?" },
        { role: "assistant", content: "", toolCalls: first.json.toolCalls },
        { role: "tool", toolCallId: "call_1", content: "{\"temp\":25,\"sky\":\"sunny\"}" },
      ],
      tools: [weather], responseFormat: { type: "json_schema", name: "answer", schema: { type: "object", properties: { summary: { type: "string" } } } },
    });
    expect(sent[1]!.body.messages).toEqual([
      { role: "user", content: "Weather in Taipei?" },
      { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Taipei\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "{\"temp\":25,\"sky\":\"sunny\"}" },
    ]);
    expect(sent[1]!.body.response_format).toEqual({ type: "json_schema", json_schema: { name: "answer", schema: { type: "object", properties: { summary: { type: "string" } } }, strict: true } });
    expect(JSON.parse(second.json.output)).toEqual({ summary: "Sunny, 25C" });

    expect((await call("POST", "/v1/playground/run", { provider: "oa", messages: [{ role: "user", content: "x" }], toolChoice: { name: "nope" }, tools: [weather] })).status).toBe(400);
    expect((await call("POST", "/v1/playground/run", { provider: "oa", messages: [{ role: "user", content: "x" }], tools: [{ name: "bad name" }] })).status).toBe(400);
    expect((await call("POST", "/v1/playground/run", { provider: "missing", messages: [{ role: "user", content: "x" }] })).status).toBe(400);
  });

  it("streams deltas and tool calls, and records the run as a trace linked to the prompt", async () => {
    await call("POST", "/v1/prompts", { name: "weather-bot", prompt: "Weather in {{city}}?" });
    provider([{ sse: [
      { model: "gpt-5-mini-2026", choices: [{ index: 0, delta: { role: "assistant", content: "Checking " } }] },
      { choices: [{ index: 0, delta: { content: "now." } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_9", function: { name: "get_weather", arguments: "{\"ci" } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "ty\":\"Oslo\"}" } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      { choices: [], usage: { prompt_tokens: 40, completion_tokens: 12, completion_tokens_details: { reasoning_tokens: 4 } } },
      "[DONE]",
    ] }]);
    const events = await sse("/v1/playground/run", {
      provider: "oa", model: "gpt-5-mini", stream: true, trace: true, promptName: "weather-bot", promptVersion: 1,
      messages: [{ role: "user", content: "Weather in Oslo?" }], tools: [weather], temperature: 0.2,
    });
    expect(events.filter((e) => e.type === "delta").map((e) => e.text).join("")).toBe("Checking now.");
    expect(events.find((e) => e.type === "tool_call").call).toEqual({ id: "call_9", name: "get_weather", arguments: "{\"city\":\"Oslo\"}" });
    const done = events[events.length - 1];
    expect(done).toMatchObject({ type: "done", output: "Checking now.", finishReason: "tool_calls", usageDetails: { input: 40, output: 8, output_reasoning: 4 } });
    expect(done.timeToFirstTokenMs).toBeGreaterThanOrEqual(0);

    const trace = (await call("GET", `/v1/traces/${done.traceId}`)).json;
    expect(trace).toMatchObject({ name: "playground", environment: "playground", tags: ["playground"], input: [{ role: "user", content: "Weather in Oslo?" }] });
    const gen = trace.observations[0];
    expect(gen).toMatchObject({ type: "generation", model: "gpt-5-mini-2026", modelParameters: { temperature: 0.2 }, promptName: "weather-bot", promptVersion: 1,
      output: { role: "assistant", content: "Checking now.", toolCalls: [{ id: "call_9", name: "get_weather" }] } });
    expect(gen.completionStartTime).toBeTruthy();
    expect(gen.usage).toMatchObject({ input: 40, output: 12 });
    expect(gen.metadata.tools[0].name).toBe("get_weather");
    const metrics = (await call("GET", "/v1/prompts/weather-bot/metrics")).json.metrics;
    expect(metrics.find((m: Json) => m.version === 1)).toMatchObject({ generations: 1 });
  });

  it("reports upstream errors as 502 and records an ERROR generation", async () => {
    provider([{ status: 429, json: { error: { message: "rate limited" } } }]);
    const res = await call("POST", "/v1/playground/run", { provider: "oa", model: "gpt-5-mini", trace: true, messages: [{ role: "user", content: "x" }] });
    expect(res.status).toBe(502);
    expect(res.json.error).toContain("rate limited");
    const gen = (await call("GET", `/v1/traces/${res.json.traceId}`)).json.observations[0];
    expect(gen).toMatchObject({ level: "ERROR" });
    expect(gen.statusMessage).toContain("429");
    const events = await sse("/v1/playground/run", { provider: "oa", model: "gpt-5-mini", stream: true, messages: [{ role: "user", content: "x" }] });
    expect(events[events.length - 1]).toMatchObject({ type: "error" });
  });
});

describe("playground with an Anthropic connection", () => {
  beforeEach(async () => {
    await connect({ provider: "claude", adapter: "anthropic", secretKey: "gl-canary-fake-key-0004" });
  });

  it("maps system, tool results and structured output onto the Messages API", async () => {
    const sent = provider([{ json: {
      model: "claude-sonnet-5-5", stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_1", name: "structured_output", input: { summary: "Rain" } }],
      usage: { input_tokens: 30, output_tokens: 9, cache_read_input_tokens: 500, cache_creation_input_tokens: 40 },
    } }]);
    const res = await call("POST", "/v1/playground/run", {
      provider: "claude", model: "claude-sonnet-5-5", temperature: 1.5,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Weather in Oslo and Bergen?" },
        { role: "assistant", content: "Checking.", toolCalls: [{ id: "toolu_a", name: "get_weather", arguments: "{\"city\":\"Oslo\"}" }, { id: "toolu_b", name: "get_weather", arguments: { city: "Bergen" } }] },
        { role: "tool", toolCallId: "toolu_a", content: "rain" },
        { role: "tool", toolCallId: "toolu_b", content: "sun" },
      ],
      tools: [weather], responseFormat: { type: "json_schema", schema: { type: "object", properties: { summary: { type: "string" } } } },
    });
    expect(res.status).toBe(200);
    expect(sent[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(sent[0]!.headers["x-api-key"]).toBe("gl-canary-fake-key-0004");
    expect(sent[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    const body = sent[0]!.body;
    expect(body).toMatchObject({ model: "claude-sonnet-5-5", system: "Be brief.", max_tokens: 4096, temperature: 1, tool_choice: { type: "tool", name: "structured_output" } });
    expect(body.tools.map((t: Json) => t.name)).toEqual(["get_weather", "structured_output"]);
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Weather in Oslo and Bergen?" }] },
      { role: "assistant", content: [{ type: "text", text: "Checking." },
        { type: "tool_use", id: "toolu_a", name: "get_weather", input: { city: "Oslo" } },
        { type: "tool_use", id: "toolu_b", name: "get_weather", input: { city: "Bergen" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "rain" }, { type: "tool_result", tool_use_id: "toolu_b", content: "sun" }] },
    ]);
    expect(JSON.parse(res.json.output)).toEqual({ summary: "Rain" });
    expect(res.json.toolCalls).toEqual([]);
    expect(res.json.usageDetails).toEqual({ input: 30, output: 9, input_cache_read: 500, input_cache_creation: 40 });
    // claude-sonnet-5-5: $2 input, $0.10 cache hit, $2.50 cache write, $10 output per 1M.
    expect(res.json.costUsd).toBeCloseTo((30 * 2 + 500 * 0.1 + 40 * 2.5 + 9 * 10) / 1e6, 12);
  });

  it("streams text and tool_use input", async () => {
    provider([{ sse: [
      { type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 25, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Let me " } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "check." } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_s", name: "get_weather", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"city\": " } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "\"Oslo\"}" } },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
      { type: "message_stop" },
    ] }]);
    const events = await sse("/v1/playground/run", { provider: "claude", model: "claude-sonnet-5-5", stream: true, messages: [{ role: "user", content: "Oslo?" }], tools: [weather] });
    expect(events.filter((e) => e.type === "delta").map((e) => e.text).join("")).toBe("Let me check.");
    expect(events.find((e) => e.type === "tool_call").call).toEqual({ id: "toolu_s", name: "get_weather", arguments: "{\"city\": \"Oslo\"}" });
    expect(events[events.length - 1]).toMatchObject({ type: "done", finishReason: "tool_use", usageDetails: { input: 25, output: 30 } });
  });
});

describe("playground with a Gemini connection", () => {
  beforeEach(async () => {
    await connect({ provider: "gemini", adapter: "google-ai-studio", secretKey: "gl-canary-fake-key-0005" });
  });

  it("maps messages, tools and JSON schema onto generateContent", async () => {
    const sent = provider([{ json: {
      modelVersion: "gemini-4-hydrogen",
      candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ functionCall: { name: "get_weather", args: { city: "Kyoto" } } }] } }],
      usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 6, thoughtsTokenCount: 14, cachedContentTokenCount: 10 },
    } }]);
    const res = await call("POST", "/v1/playground/run", {
      provider: "gemini", model: "gemini-4-hydrogen", maxTokens: 500, seed: 7, toolChoice: { name: "get_weather" },
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Kyoto?" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "get_weather", arguments: "{\"city\":\"Kyoto\"}" }] },
        { role: "tool", toolCallId: "c1", content: "{\"sky\":\"clear\"}" },
      ],
      tools: [weather], responseFormat: { type: "json_schema", schema: { type: "object" } },
    });
    expect(res.status).toBe(200);
    expect(sent[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent");
    expect(sent[0]!.headers["x-goog-api-key"]).toBe("gl-canary-fake-key-0005");
    expect(sent[0]!.body).toEqual({
      contents: [
        { role: "user", parts: [{ text: "Kyoto?" }] },
        { role: "model", parts: [{ functionCall: { id: "c1", name: "get_weather", args: { city: "Kyoto" } } }] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "get_weather", response: { sky: "clear" } } }] },
      ],
      systemInstruction: { parts: [{ text: "Be brief." }] },
      tools: [{ functionDeclarations: [{ name: "get_weather", description: "Current weather", parametersJsonSchema: weather.parameters }] }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] } },
      generationConfig: { maxOutputTokens: 500, seed: 7, responseMimeType: "application/json", responseJsonSchema: { type: "object" } },
    });
    expect(res.json.toolCalls).toEqual([{ id: "call_1", name: "get_weather", arguments: "{\"city\":\"Kyoto\"}" }]);
    expect(res.json.usageDetails).toEqual({ input: 40, input_cache_read: 10, output: 6, output_reasoning: 14 });
  });

  it("streams with alt=sse", async () => {
    const sent = provider([{ sse: [
      { candidates: [{ content: { role: "model", parts: [{ text: "Clear " }] } }] },
      { candidates: [{ content: { role: "model", parts: [{ text: "skies." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 } },
    ] }]);
    const events = await sse("/v1/playground/run", { provider: "gemini", model: "gemini-4-hydrogen", stream: true, messages: [{ role: "user", content: "Kyoto?" }] });
    expect(sent[0]!.url).toContain(":streamGenerateContent?alt=sse");
    expect(events.filter((e) => e.type === "delta").map((e) => e.text)).toEqual(["Clear ", "skies."]);
    expect(events[events.length - 1]).toMatchObject({ type: "done", output: "Clear skies.", finishReason: "STOP", usageDetails: { input: 8, output: 3 } });
  });
});

describe("playground with the mock provider", () => {
  it("streams and emulates one tool call", async () => {
    const events = await sse("/v1/playground/run", { stream: true, messages: [{ role: "user", content: "hi" }] });
    expect(events[0].type).toBe("delta");
    expect(events[events.length - 1]).toMatchObject({ type: "done", provider: "mock", model: "mock-model" });
    const tool = await call("POST", "/v1/playground/run", { messages: [{ role: "user", content: "hi" }], tools: [weather] });
    expect(tool.json).toMatchObject({ finishReason: "tool_calls", toolCalls: [{ name: "get_weather" }] });
  });
});
