/**
 * Playground (P5): run a chat prompt against an LLM connection.
 *
 *   GET  /v1/playground/config   LLM connections with their models, plus the env provider
 *   POST /v1/playground/run      { messages, variables?, placeholders?, provider?, model?, temperature?, maxTokens?, seed?,
 *                                  tools?, toolChoice?, responseFormat?, stream?, trace?, promptName?, promptVersion? }
 *
 * `provider` names an LLM connection (`llm-connections.ts`). Without it the
 * env provider is used (GATELANE_JUDGE_PROVIDER / _API_KEY / _MODEL / _BASE_URL,
 * shared with the online evaluators). Prompt references in message contents
 * are expanded before variables are filled. Messages may carry assistant
 * `toolCalls` and `tool` results, so a tool loop can be continued by hand.
 *
 * `stream: true` answers with server-sent events: `{type:"delta",text}`,
 * `{type:"tool_call",call}`, then `{type:"done",...result}` (or `{type:"error"}`).
 * `trace: true` records the run as a trace (environment "playground") with one
 * generation linked to `promptName` / `promptVersion`.
 */
import { Hono } from "hono";
import { MockLLMCaller } from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";
import { ValidationError, upsertObservation, upsertTrace } from "./tracing-store.js";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { inferCost } from "./pricing.js";
import { PromptNotFound, resolveReferences } from "./prompts-store.js";
import { EncryptionUnavailable } from "./secrets.js";
import { listConnections, loadConnection, modelsFor } from "./llm-connections.js";
import {
  UpstreamError, chatEvents, usageDetails,
  type Adapter, type ChatMsg, type ChatRequest, type ChatResult, type Connection, type ResponseFormat, type StreamEvent,
  type ToolCall, type ToolChoice, type ToolDef,
} from "./llm-chat.js";

export const playgroundApi = new Hono<AppEnv>();
playgroundApi.use("/playground/*", requireProject);
playgroundApi.onError((err, c) => {
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  if (err instanceof PromptNotFound) return c.json({ error: `prompt reference: ${err.message}` }, 400);
  if (err instanceof EncryptionUnavailable) return c.json({ error: err.message }, 503);
  throw err;
});

const ROLES = new Set(["system", "user", "assistant", "tool"]);
const MAX_MESSAGES = 200;

type InMessage = { role?: unknown; content?: unknown; type?: unknown; name?: unknown; toolCalls?: unknown; toolCallId?: unknown };

/** Replace {{var}} with values; unknown variables are left as-is so they stay visible. */
export function compileTemplate(text: string, variables: Record<string, string>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => (key in variables ? variables[key]! : m));
}

function checkToolCalls(v: unknown, where: string): ToolCall[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new ValidationError(`${where}: toolCalls must be an array`);
  return v.map((t, i) => {
    const x = (t ?? {}) as Record<string, unknown>;
    if (typeof x.id !== "string" || typeof x.name !== "string") throw new ValidationError(`${where}: toolCalls[${i}] needs id and name`);
    return { id: x.id, name: x.name, arguments: typeof x.arguments === "string" ? x.arguments : JSON.stringify(x.arguments ?? {}) };
  });
}

/** Expand placeholders and fill variables; returns provider-neutral messages. */
export function compileMessages(
  messages: unknown,
  variables: Record<string, string> = {},
  placeholders: Record<string, unknown> = {},
): ChatMsg[] {
  if (!Array.isArray(messages) || messages.length === 0) throw new ValidationError("messages must be a non-empty array");
  const out: ChatMsg[] = [];
  const push = (m: InMessage, where: string) => {
    if (typeof m.role !== "string" || !ROLES.has(m.role)) throw new ValidationError(`${where}: role must be system, user, assistant or tool`);
    if (typeof m.content !== "string") throw new ValidationError(`${where}: content must be a string`);
    const content = compileTemplate(m.content, variables);
    if (m.role === "tool") {
      if (typeof m.toolCallId !== "string" || !m.toolCallId) throw new ValidationError(`${where}: a tool message needs toolCallId`);
      out.push({ role: "tool", toolCallId: m.toolCallId, content });
    } else if (m.role === "assistant") {
      const toolCalls = checkToolCalls(m.toolCalls, where);
      out.push({ role: "assistant", content, ...(toolCalls?.length ? { toolCalls } : {}) });
    } else {
      out.push({ role: m.role as "system" | "user", content });
    }
  };
  messages.forEach((raw, i) => {
    const m = (raw ?? {}) as InMessage;
    if (m.type === "placeholder") {
      const name = String(m.name ?? "");
      const fill = placeholders[name];
      if (fill === undefined) return; // unfilled placeholder: dropped, like Langfuse's compile
      if (!Array.isArray(fill)) throw new ValidationError(`placeholder "${name}" must be an array of messages`);
      fill.forEach((f, j) => push((f ?? {}) as InMessage, `placeholder "${name}" message ${j}`));
      return;
    }
    push(m, `message ${i}`);
  });
  if (out.length > MAX_MESSAGES) throw new ValidationError(`at most ${MAX_MESSAGES} messages`);
  return out;
}

const stringRecord = (v: unknown, field: string): Record<string, string> => {
  if (v === undefined || v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new ValidationError(`${field} must be an object`);
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, typeof x === "string" ? x : JSON.stringify(x)]));
};

const optionalNumber = (v: unknown, field: string, min: number, max: number): number | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new ValidationError(`${field} must be between ${min} and ${max}`);
  return n;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

function checkTools(v: unknown): ToolDef[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new ValidationError("tools must be an array");
  if (v.length > 64) throw new ValidationError("at most 64 tools");
  const seen = new Set<string>();
  return v.map((t, i) => {
    if (!isObject(t) || typeof t.name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(t.name)) {
      throw new ValidationError(`tools[${i}].name must be 1-64 letters, digits, _ or -`);
    }
    if (seen.has(t.name)) throw new ValidationError(`duplicate tool "${t.name}"`);
    seen.add(t.name);
    const parameters = t.parameters ?? { type: "object", properties: {} };
    if (!isObject(parameters)) throw new ValidationError(`tools[${i}].parameters must be a JSON schema object`);
    return { name: t.name, ...(typeof t.description === "string" && t.description ? { description: t.description } : {}), parameters };
  });
}

function checkToolChoice(v: unknown, tools: ToolDef[] | undefined): ToolChoice | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (v === "auto" || v === "none" || v === "required") return v;
  if (isObject(v) && typeof v.name === "string" && tools?.some((t) => t.name === v.name)) return { name: v.name };
  throw new ValidationError('toolChoice must be "auto", "none", "required" or { name } of a listed tool');
}

function checkResponseFormat(v: unknown): ResponseFormat | undefined {
  if (v === undefined || v === null) return undefined;
  if (isObject(v) && v.type === "json_object") return { type: "json_object" };
  if (isObject(v) && v.type === "json_schema" && isObject(v.schema)) {
    const name = typeof v.name === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(v.name) ? v.name : "response";
    return { type: "json_schema", name, schema: v.schema, ...(typeof v.strict === "boolean" ? { strict: v.strict } : {}) };
  }
  throw new ValidationError('responseFormat must be { type: "json_object" } or { type: "json_schema", name?, schema }');
}

/** The env provider (GATELANE_JUDGE_*) as a connection; `null` for mock. */
function envConnection(env: Env): Connection | null {
  const provider = (env.GATELANE_JUDGE_PROVIDER || "mock").toLowerCase();
  if (provider === "mock") return null;
  if (provider !== "openai" && provider !== "anthropic") {
    throw new NotConfigured(`unsupported GATELANE_JUDGE_PROVIDER "${provider}" (expected openai | anthropic | mock)`);
  }
  if (!env.GATELANE_JUDGE_API_KEY) throw new NotConfigured("GATELANE_JUDGE_API_KEY is not set");
  const base = env.GATELANE_JUDGE_BASE_URL?.replace(/\/+$/, "");
  // The env base URL has no /v1 (the engine callers append it); llm-chat's OpenAI base includes it.
  return { adapter: provider, apiKey: env.GATELANE_JUDGE_API_KEY, baseURL: provider === "openai" ? `${base || "https://api.openai.com"}/v1` : base || null };
}

class NotConfigured extends Error {}

playgroundApi.get("/playground/config", async (c) => {
  const provider = (c.env.GATELANE_JUDGE_PROVIDER || "mock").toLowerCase();
  let connections: { id: string; provider: string; adapter: string; models: string[] }[] = [];
  try {
    connections = (await listConnections(c.env, projectOf(c))).map((r) => ({ id: String(r.id), provider: String(r.provider), adapter: String(r.adapter), models: modelsFor(r) }));
  } catch { /* table missing on an old database */ }
  return c.json({
    provider, defaultModel: c.env.GATELANE_JUDGE_MODEL || null,
    configured: provider === "mock" || !!c.env.GATELANE_JUDGE_API_KEY,
    connections,
  });
});

/** Mock runs: echo the last message (and call the first tool once when tools are given). */
async function* mockEvents(req: ChatRequest, stream: boolean): AsyncGenerator<StreamEvent> {
  const res = await new MockLLMCaller({ quality: 0.9 }).call({
    candidate_ref: "playground", model: req.model,
    messages: req.messages.map((m) => ({ role: m.role === "tool" ? "user" : m.role, content: m.content })),
  });
  const lastIsTool = req.messages[req.messages.length - 1]?.role === "tool";
  const tool = req.tools?.[0];
  const toolCalls: ToolCall[] = tool && !lastIsTool && req.toolChoice !== "none" ? [{ id: "call_mock_1", name: tool.name, arguments: "{}" }] : [];
  const content = toolCalls.length ? "" : req.responseFormat ? JSON.stringify({ echo: req.messages[req.messages.length - 1]?.content ?? "" }) : res.content;
  if (stream && content) yield { type: "delta", text: content };
  for (const call of stream ? toolCalls : []) yield { type: "tool_call", call };
  yield {
    type: "done",
    result: { content, toolCalls, finishReason: toolCalls.length ? "tool_calls" : "stop", usage: { input: res.tokens_in ?? 0, output: res.tokens_out ?? 0 }, model: req.model },
  };
}

interface RunContext {
  projectId: string;
  providerName: string;
  adapter: Adapter | "mock";
  req: ChatRequest;
  messages: ChatMsg[];
  trace: boolean;
  promptName: string | null;
  promptVersion: number | null;
  body: Record<string, unknown>;
}

async function finishRun(env: Env, rc: RunContext, result: ChatResult | null, error: string | null, startedAt: number, firstTokenAt: number | null) {
  const end = Date.now();
  const details = result ? (rc.adapter === "mock" ? { input: result.usage?.input ?? 0, output: result.usage?.output ?? 0 } : usageDetails(result.usage, rc.adapter)) : null;
  const model = result?.model || rc.req.model;
  const at = new Date(startedAt).toISOString();
  // Price the model the provider reports; fall back to the requested name (e.g. an alias or snapshot not in the table).
  const price = async (m: string) => (m && details ? inferCost(env, m, { tokensIn: null, tokensOut: null, details }, at, rc.projectId) : null);
  const cost = (await price(model)) ?? (model !== rc.req.model ? await price(rc.req.model) : null);
  const tokensIn = details ? Object.entries(details).filter(([k]) => k.startsWith("input")).reduce((a, [, n]) => a + n, 0) : null;
  const tokensOut = details ? Object.entries(details).filter(([k]) => k.startsWith("output")).reduce((a, [, n]) => a + n, 0) : null;
  const output = result
    ? (result.toolCalls.length ? { role: "assistant", content: result.content, toolCalls: result.toolCalls } : result.content)
    : null;
  let traceId: string | null = null;
  if (rc.trace) {
    traceId = crypto.randomUUID().replace(/-/g, "");
    const modelParameters = {
      ...(rc.req.temperature !== undefined ? { temperature: rc.req.temperature } : {}),
      ...(rc.req.maxTokens !== undefined ? { max_tokens: rc.req.maxTokens } : {}),
      ...(rc.req.seed !== undefined ? { seed: rc.req.seed } : {}),
      ...(rc.req.toolChoice !== undefined ? { tool_choice: rc.req.toolChoice } : {}),
    };
    await upsertTrace(env, rc.projectId, {
      id: traceId, name: "playground", timestamp: at, input: rc.messages, output, environment: "playground", tags: ["playground"],
      metadata: { provider: rc.providerName },
    });
    await upsertObservation(env, rc.projectId, {
      id: crypto.randomUUID(), traceId, type: "generation", name: "playground-run", startTime: at, endTime: new Date(end).toISOString(),
      ...(firstTokenAt ? { completionStartTime: new Date(firstTokenAt).toISOString() } : {}),
      model, modelParameters, input: rc.messages, output,
      metadata: {
        provider: rc.providerName, adapter: rc.adapter, finishReason: result?.finishReason ?? null,
        ...(rc.req.tools?.length ? { tools: rc.req.tools } : {}), ...(rc.req.responseFormat ? { responseFormat: rc.req.responseFormat } : {}),
      },
      level: error ? "ERROR" : "DEFAULT", statusMessage: error,
      tokensIn, tokensOut, usageDetails: details, costUsd: cost?.total ?? null, costDetails: cost?.details ?? null,
      promptName: rc.promptName, promptVersion: rc.promptVersion, environment: "playground",
    });
  }
  return {
    output: result?.content ?? null,
    toolCalls: result?.toolCalls ?? [],
    model: model || null,
    provider: rc.providerName,
    messages: rc.messages,
    latencyMs: end - startedAt,
    timeToFirstTokenMs: firstTokenAt ? firstTokenAt - startedAt : null,
    tokensIn, tokensOut, usageDetails: details,
    costUsd: cost?.total ?? null,
    finishReason: result?.finishReason ?? null,
    error,
    traceId,
  };
}

playgroundApi.post("/playground/run", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const placeholders = b.placeholders ?? {};
  if (!isObject(placeholders)) throw new ValidationError("placeholders must be an object");
  // Prompt references (@@@langfusePrompt:…@@@) are expanded first, so a raw prompt version runs as it would in production.
  const raw = Array.isArray(b.messages)
    ? await Promise.all((b.messages as InMessage[]).map(async (m) =>
      m && typeof m.content === "string" ? { ...m, content: await resolveReferences(c.env, projectOf(c), m.content) } : m))
    : b.messages;
  const messages = compileMessages(raw, stringRecord(b.variables, "variables"), placeholders);
  const tools = checkTools(b.tools);
  const req: ChatRequest = {
    model: "",
    messages,
    ...(optionalNumber(b.temperature, "temperature", 0, 2) !== undefined ? { temperature: Number(b.temperature) } : {}),
    ...(optionalNumber(b.maxTokens, "maxTokens", 1, 200_000) !== undefined ? { maxTokens: Number(b.maxTokens) } : {}),
    ...(optionalNumber(b.seed, "seed", 0, Number.MAX_SAFE_INTEGER) !== undefined ? { seed: Number(b.seed) } : {}),
    ...(tools?.length ? { tools } : {}),
  };
  const toolChoice = checkToolChoice(b.toolChoice, tools);
  if (toolChoice) req.toolChoice = toolChoice;
  const responseFormat = checkResponseFormat(b.responseFormat);
  if (responseFormat) req.responseFormat = responseFormat;
  const promptVersion = b.promptVersion === undefined || b.promptVersion === null ? null : optionalNumber(b.promptVersion, "promptVersion", 1, Number.MAX_SAFE_INTEGER) ?? null;
  const promptName = typeof b.promptName === "string" && b.promptName ? b.promptName : null;
  const requestedModel = typeof b.model === "string" && b.model.trim() ? b.model.trim() : "";

  let conn: Connection | null;
  let providerName: string;
  if (typeof b.provider === "string" && b.provider) {
    const found = await loadConnection(c.env, projectOf(c), b.provider);
    if (!found) return c.json({ error: `LLM connection "${b.provider}" not found` }, 400);
    conn = found.conn;
    providerName = String(found.row.provider);
    req.model = requestedModel || modelsFor(found.row)[0] || "";
    if (!req.model) throw new ValidationError("model is required for this connection");
  } else {
    try {
      conn = envConnection(c.env);
    } catch (err) {
      return c.json({ error: `playground LLM is not configured: ${err instanceof Error ? err.message : String(err)}` }, 503);
    }
    providerName = conn ? conn.adapter : "mock";
    req.model = requestedModel || c.env.GATELANE_JUDGE_MODEL || (conn ? "" : "mock-model");
    if (!req.model) throw new ValidationError("model is required (or set GATELANE_JUDGE_MODEL)");
  }
  const rc: RunContext = {
    projectId: projectOf(c),
    providerName, adapter: conn ? conn.adapter : "mock", req, messages, trace: b.trace === true, promptName, promptVersion, body: b,
  };
  const stream = b.stream === true;
  const events = () => (conn ? chatEvents(conn, req, stream) : mockEvents(req, stream));
  const startedAt = Date.now();

  if (!stream) {
    let result: ChatResult | null = null;
    let error: string | null = null;
    try {
      for await (const ev of events()) if (ev.type === "done") result = ev.result;
    } catch (err) {
      error = err instanceof UpstreamError ? err.message : `request failed: ${String((err as Error).message ?? err)}`;
    }
    return c.json(await finishRun(c.env, rc, result, error, startedAt, null), error ? 502 : 200);
  }

  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      let result: ChatResult | null = null;
      let error: string | null = null;
      let first: number | null = null;
      try {
        for await (const ev of events()) {
          if (ev.type === "done") { result = ev.result; continue; }
          if (first === null) first = Date.now();
          send(ev);
        }
      } catch (err) {
        error = err instanceof UpstreamError ? err.message : `request failed: ${String((err as Error).message ?? err)}`;
      }
      const summary = await finishRun(c.env, rc, result, error, startedAt, first).catch((e) => ({ error: String(e) }));
      send(error ? { type: "error", ...summary } : { type: "done", ...summary });
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
});
