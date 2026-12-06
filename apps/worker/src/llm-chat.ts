/**
 * Provider-neutral chat calls for the playground (P5): tool calling,
 * structured output and streaming over OpenAI-compatible, Anthropic and
 * Google AI Studio (Gemini) APIs, using plain fetch.
 *
 * Structured output: OpenAI `response_format: json_schema`; Gemini
 * `responseJsonSchema`; Anthropic a forced tool whose input is the answer
 * (works on every Claude model with tool use).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider JSON is untyped and read defensively
type J = any;

export type Adapter = "openai" | "anthropic" | "google-ai-studio";
export const ADAPTERS: Adapter[] = ["openai", "anthropic", "google-ai-studio"];

export interface ToolCall { id: string; name: string; arguments: string }
export type ChatMsg =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export interface ToolDef { name: string; description?: string; parameters: Record<string, unknown> }
export type ToolChoice = "auto" | "none" | "required" | { name: string };
export type ResponseFormat = { type: "json_object" } | { type: "json_schema"; name: string; schema: Record<string, unknown>; strict?: boolean };

export interface ChatRequest {
  model: string;
  messages: ChatMsg[];
  temperature?: number;
  maxTokens?: number;
  seed?: number;
  tools?: ToolDef[];
  toolChoice?: ToolChoice;
  responseFormat?: ResponseFormat;
}

export interface ChatUsage { input: number; output: number; cacheRead?: number; cacheWrite?: number; reasoning?: number }

export interface ChatResult {
  content: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: ChatUsage | null;
  model: string;
}

export interface Connection {
  adapter: Adapter;
  apiKey: string;
  baseURL?: string | null;
  extraHeaders?: Record<string, string>;
}

export type StreamEvent = { type: "delta"; text: string } | { type: "tool_call"; call: ToolCall } | { type: "done"; result: ChatResult };

export class UpstreamError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const ANTHROPIC_STRUCTURED_TOOL = "structured_output";

// --- SSE ------------------------------------------------------------------------

async function* sseData(res: Response): AsyncGenerator<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.search(/\r?\n\r?\n/)) !== -1) {
      const block = buf.slice(0, i);
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, "");
      const data = block.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
      if (data) yield data;
    }
    if (done) break;
  }
  const rest = buf.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
  if (rest) yield rest;
}

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<Response> {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!res.ok) throw new UpstreamError(res.status, `HTTP ${res.status}: ${(await res.text()).slice(0, 1000)}`);
  return res;
}

const trimSlash = (s: string) => s.replace(/\/+$/, "");

// --- OpenAI-compatible -----------------------------------------------------------

function openaiBody(req: ChatRequest, official: boolean, stream: boolean) {
  const messages = req.messages.map((m) => {
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
    if (m.role === "assistant" && m.toolCalls?.length) {
      return {
        role: "assistant", content: m.content || null,
        tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } })),
      };
    }
    return { role: m.role, content: m.content };
  });
  return {
    model: req.model,
    messages,
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    // api.openai.com rejects max_tokens on reasoning models; compatible servers often only know max_tokens.
    ...(req.maxTokens !== undefined ? (official ? { max_completion_tokens: req.maxTokens } : { max_tokens: req.maxTokens }) : {}),
    ...(req.seed !== undefined ? { seed: req.seed } : {}),
    ...(req.tools?.length ? { tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: t.parameters } })) } : {}),
    ...(req.toolChoice ? { tool_choice: typeof req.toolChoice === "string" ? req.toolChoice : { type: "function", function: { name: req.toolChoice.name } } } : {}),
    ...(req.responseFormat
      ? { response_format: req.responseFormat.type === "json_object"
        ? { type: "json_object" }
        : { type: "json_schema", json_schema: { name: req.responseFormat.name, schema: req.responseFormat.schema, strict: req.responseFormat.strict ?? true } } }
      : {}),
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
}

function openaiUsage(u: Record<string, unknown> | undefined): ChatUsage | null {
  if (!u) return null;
  const details = (u.prompt_tokens_details ?? {}) as Record<string, number>;
  const out = (u.completion_tokens_details ?? {}) as Record<string, number>;
  return {
    input: Number(u.prompt_tokens ?? 0), output: Number(u.completion_tokens ?? 0),
    ...(details.cached_tokens ? { cacheRead: details.cached_tokens } : {}),
    ...(out.reasoning_tokens ? { reasoning: out.reasoning_tokens } : {}),
  };
}

async function* openaiChat(conn: Connection, req: ChatRequest, stream: boolean): AsyncGenerator<StreamEvent> {
  const base = trimSlash(conn.baseURL || "https://api.openai.com/v1");
  const official = base.startsWith("https://api.openai.com");
  const res = await post(`${base}/chat/completions`, { Authorization: `Bearer ${conn.apiKey}`, ...conn.extraHeaders }, openaiBody(req, official, stream));
  if (!stream) {
    const j = (await res.json()) as Record<string, J>;
    const choice = j.choices?.[0] ?? {};
    const toolCalls = ((choice.message?.tool_calls ?? []) as J[]).map((t) => ({ id: String(t.id), name: String(t.function?.name), arguments: String(t.function?.arguments ?? "") }));
    yield { type: "done", result: { content: choice.message?.content ?? "", toolCalls, finishReason: choice.finish_reason ?? null, usage: openaiUsage(j.usage), model: j.model ?? req.model } };
    return;
  }
  let content = "";
  let finish: string | null = null;
  let usage: ChatUsage | null = null;
  let model = req.model;
  const calls: { id: string; name: string; arguments: string }[] = [];
  for await (const data of sseData(res)) {
    if (data === "[DONE]") break;
    const j = JSON.parse(data) as Record<string, J>;
    if (j.model) model = j.model;
    if (j.usage) usage = openaiUsage(j.usage);
    const choice = j.choices?.[0];
    if (!choice) continue;
    if (choice.finish_reason) finish = choice.finish_reason;
    const d = choice.delta ?? {};
    if (typeof d.content === "string" && d.content) {
      content += d.content;
      yield { type: "delta", text: d.content };
    }
    for (const t of (d.tool_calls ?? []) as J[]) {
      const i = Number(t.index ?? 0);
      calls[i] ??= { id: "", name: "", arguments: "" };
      if (t.id) calls[i].id = t.id;
      if (t.function?.name) calls[i].name += t.function.name;
      if (t.function?.arguments) calls[i].arguments += t.function.arguments;
    }
  }
  const toolCalls = calls.filter(Boolean);
  for (const call of toolCalls) yield { type: "tool_call", call };
  yield { type: "done", result: { content, toolCalls, finishReason: finish, usage, model } };
}

// --- Anthropic -------------------------------------------------------------------

function anthropicBody(req: ChatRequest, stream: boolean) {
  const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const messages: { role: "user" | "assistant"; content: unknown[] }[] = [];
  const push = (role: "user" | "assistant", block: unknown) => {
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(block);
    else messages.push({ role, content: [block] });
  };
  for (const m of req.messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") { push("user", { type: "tool_result", tool_use_id: m.toolCallId, content: m.content }); continue; }
    if (m.content) push(m.role, { type: "text", text: m.content });
    if (m.role === "assistant") {
      for (const t of m.toolCalls ?? []) {
        let input: unknown = {};
        try { input = t.arguments ? JSON.parse(t.arguments) : {}; } catch { input = { _raw: t.arguments }; }
        push("assistant", { type: "tool_use", id: t.id, name: t.name, input });
      }
    }
  }
  let tools = (req.tools ?? []).map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), input_schema: t.parameters }));
  let toolChoice: unknown = req.toolChoice === undefined ? undefined
    : req.toolChoice === "required" ? { type: "any" }
      : typeof req.toolChoice === "string" ? { type: req.toolChoice } : { type: "tool", name: req.toolChoice.name };
  if (req.responseFormat) {
    const schema = req.responseFormat.type === "json_schema" ? req.responseFormat.schema : { type: "object" };
    tools = [...tools, { name: ANTHROPIC_STRUCTURED_TOOL, description: "Return the final answer in this structure.", input_schema: schema }];
    toolChoice = { type: "tool", name: ANTHROPIC_STRUCTURED_TOOL };
  }
  return {
    model: req.model,
    max_tokens: req.maxTokens ?? 4096,
    messages,
    ...(system ? { system } : {}),
    ...(req.temperature !== undefined ? { temperature: Math.min(1, req.temperature) } : {}),
    ...(tools.length ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(stream ? { stream: true } : {}),
  };
}

function anthropicUsage(u: Record<string, number> | undefined, prev?: ChatUsage | null): ChatUsage | null {
  if (!u && !prev) return null;
  return {
    input: u?.input_tokens ?? prev?.input ?? 0,
    output: u?.output_tokens ?? prev?.output ?? 0,
    ...((u?.cache_read_input_tokens ?? prev?.cacheRead) ? { cacheRead: u?.cache_read_input_tokens ?? prev?.cacheRead } : {}),
    ...((u?.cache_creation_input_tokens ?? prev?.cacheWrite) ? { cacheWrite: u?.cache_creation_input_tokens ?? prev?.cacheWrite } : {}),
  };
}

/** The forced structured-output tool becomes the text answer. */
function unwrapStructured(req: ChatRequest, content: string, toolCalls: ToolCall[]) {
  if (!req.responseFormat) return { content, toolCalls };
  const answer = toolCalls.find((t) => t.name === ANTHROPIC_STRUCTURED_TOOL);
  return { content: answer ? answer.arguments : content, toolCalls: toolCalls.filter((t) => t !== answer) };
}

async function* anthropicChat(conn: Connection, req: ChatRequest, stream: boolean): AsyncGenerator<StreamEvent> {
  const base = trimSlash(conn.baseURL || "https://api.anthropic.com");
  const res = await post(`${base}/v1/messages`, { "x-api-key": conn.apiKey, "anthropic-version": "2023-06-01", ...conn.extraHeaders }, anthropicBody(req, stream));
  if (!stream) {
    const j = (await res.json()) as Record<string, J>;
    let content = "";
    const calls: ToolCall[] = [];
    for (const b of (j.content ?? []) as J[]) {
      if (b.type === "text") content += b.text;
      if (b.type === "tool_use") calls.push({ id: String(b.id), name: String(b.name), arguments: JSON.stringify(b.input ?? {}) });
    }
    const out = unwrapStructured(req, content, calls);
    yield { type: "done", result: { ...out, finishReason: j.stop_reason ?? null, usage: anthropicUsage(j.usage), model: j.model ?? req.model } };
    return;
  }
  let content = "";
  let finish: string | null = null;
  let usage: ChatUsage | null = null;
  let model = req.model;
  const blocks: Record<number, ToolCall> = {};
  for await (const data of sseData(res)) {
    const j = JSON.parse(data) as Record<string, J>;
    switch (j.type) {
      case "message_start":
        model = j.message?.model ?? model;
        usage = anthropicUsage(j.message?.usage);
        break;
      case "content_block_start":
        if (j.content_block?.type === "tool_use") blocks[j.index] = { id: j.content_block.id, name: j.content_block.name, arguments: "" };
        break;
      case "content_block_delta":
        if (j.delta?.type === "text_delta") {
          content += j.delta.text;
          if (!req.responseFormat) yield { type: "delta", text: j.delta.text };
        } else if (j.delta?.type === "input_json_delta" && blocks[j.index]) {
          blocks[j.index]!.arguments += j.delta.partial_json ?? "";
          if (req.responseFormat && blocks[j.index]!.name === ANTHROPIC_STRUCTURED_TOOL && j.delta.partial_json) {
            yield { type: "delta", text: j.delta.partial_json };
          }
        }
        break;
      case "message_delta":
        finish = j.delta?.stop_reason ?? finish;
        usage = anthropicUsage(j.usage, usage);
        break;
      case "error":
        throw new UpstreamError(502, `stream error: ${JSON.stringify(j.error ?? j).slice(0, 500)}`);
    }
  }
  const calls = Object.keys(blocks).sort((a, b) => Number(a) - Number(b)).map((k) => ({ ...blocks[Number(k)]!, arguments: blocks[Number(k)]!.arguments || "{}" }));
  const out = unwrapStructured(req, content, calls);
  for (const call of out.toolCalls) yield { type: "tool_call", call };
  yield { type: "done", result: { ...out, finishReason: finish, usage, model } };
}

// --- Google AI Studio (Gemini) ------------------------------------------------------

function googleBody(req: ChatRequest) {
  const names = new Map<string, string>();
  for (const m of req.messages) if (m.role === "assistant") for (const t of m.toolCalls ?? []) names.set(t.id, t.name);
  const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
  const contents: { role: "user" | "model"; parts: unknown[] }[] = [];
  const push = (role: "user" | "model", part: unknown) => {
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else contents.push({ role, parts: [part] });
  };
  for (const m of req.messages) {
    if (m.role === "system") continue;
    if (m.role === "tool") {
      let response: unknown;
      try { response = JSON.parse(m.content); } catch { response = m.content; }
      push("user", { functionResponse: { id: m.toolCallId, name: names.get(m.toolCallId) ?? "tool", response: typeof response === "object" && response !== null && !Array.isArray(response) ? response : { content: response } } });
      continue;
    }
    const role = m.role === "assistant" ? "model" : "user";
    if (m.content) push(role, { text: m.content });
    if (m.role === "assistant") {
      for (const t of m.toolCalls ?? []) {
        let args: unknown = {};
        try { args = t.arguments ? JSON.parse(t.arguments) : {}; } catch { args = {}; }
        push("model", { functionCall: { id: t.id, name: t.name, args } });
      }
    }
  }
  const mode = req.toolChoice === undefined ? undefined
    : req.toolChoice === "auto" ? { mode: "AUTO" }
      : req.toolChoice === "none" ? { mode: "NONE" }
        : req.toolChoice === "required" ? { mode: "ANY" } : { mode: "ANY", allowedFunctionNames: [req.toolChoice.name] };
  const generationConfig = {
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}),
    ...(req.seed !== undefined ? { seed: req.seed } : {}),
    ...(req.responseFormat ? { responseMimeType: "application/json" } : {}),
    ...(req.responseFormat?.type === "json_schema" ? { responseJsonSchema: req.responseFormat.schema } : {}),
  };
  return {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(req.tools?.length ? { tools: [{ functionDeclarations: req.tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), parametersJsonSchema: t.parameters })) }] } : {}),
    ...(mode ? { toolConfig: { functionCallingConfig: mode } } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
}

function googleUsage(u: Record<string, number> | undefined): ChatUsage | null {
  if (!u) return null;
  return {
    input: u.promptTokenCount ?? 0,
    // Gemini bills thinking tokens as output; candidatesTokenCount excludes them.
    output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
    ...(u.cachedContentTokenCount ? { cacheRead: u.cachedContentTokenCount } : {}),
    ...(u.thoughtsTokenCount ? { reasoning: u.thoughtsTokenCount } : {}),
  };
}

async function* googleChat(conn: Connection, req: ChatRequest, stream: boolean): AsyncGenerator<StreamEvent> {
  const base = trimSlash(conn.baseURL || "https://generativelanguage.googleapis.com/v1beta");
  const model = req.model.replace(/^models\//, "");
  const url = `${base}/models/${encodeURIComponent(model)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
  const res = await post(url, { "x-goog-api-key": conn.apiKey, ...conn.extraHeaders }, googleBody(req));
  let content = "";
  let finish: string | null = null;
  let usage: ChatUsage | null = null;
  let modelVersion = req.model;
  const calls: ToolCall[] = [];
  const handle = function* (j: Record<string, J>): Generator<StreamEvent> {
    if (j.usageMetadata) usage = googleUsage(j.usageMetadata);
    if (j.modelVersion) modelVersion = j.modelVersion;
    const cand = j.candidates?.[0];
    if (!cand) return;
    if (cand.finishReason) finish = cand.finishReason;
    for (const p of (cand.content?.parts ?? []) as J[]) {
      if (typeof p.text === "string" && !p.thought) {
        content += p.text;
        if (stream && p.text) yield { type: "delta", text: p.text };
      }
      if (p.functionCall) {
        calls.push({ id: String(p.functionCall.id ?? `call_${calls.length + 1}`), name: String(p.functionCall.name), arguments: JSON.stringify(p.functionCall.args ?? {}) });
      }
    }
  };
  if (stream) {
    for await (const data of sseData(res)) yield* handle(JSON.parse(data));
  } else {
    yield* handle((await res.json()) as Record<string, J>);
  }
  for (const call of stream ? calls : []) yield { type: "tool_call", call };
  yield { type: "done", result: { content, toolCalls: calls, finishReason: finish, usage, model: modelVersion } };
}

// --- entry points --------------------------------------------------------------------

export function chatEvents(conn: Connection, req: ChatRequest, stream: boolean): AsyncGenerator<StreamEvent> {
  switch (conn.adapter) {
    case "openai": return openaiChat(conn, req, stream);
    case "anthropic": return anthropicChat(conn, req, stream);
    case "google-ai-studio": return googleChat(conn, req, stream);
    default: throw new Error(`unsupported adapter "${String(conn.adapter)}"`);
  }
}

export async function chat(conn: Connection, req: ChatRequest): Promise<ChatResult> {
  for await (const ev of chatEvents(conn, req, false)) if (ev.type === "done") return ev.result;
  throw new UpstreamError(502, "no response");
}

/** Usage → the Langfuse usage buckets stored on observations. */
export function usageDetails(u: ChatUsage | null, adapter: Adapter): Record<string, number> | null {
  if (!u) return null;
  // OpenAI and Gemini count cached / reasoning tokens inside input / output; Anthropic reports them separately.
  const separate = adapter === "anthropic";
  const out: Record<string, number> = {
    input: separate ? u.input : Math.max(0, u.input - (u.cacheRead ?? 0)),
    output: Math.max(0, u.output - (u.reasoning ?? 0)),
  };
  if (u.cacheRead) out.input_cache_read = u.cacheRead;
  if (u.cacheWrite) out.input_cache_creation = u.cacheWrite;
  if (u.reasoning) out.output_reasoning = u.reasoning;
  return out;
}
