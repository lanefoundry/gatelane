/**
 * Playground (P5): run a chat prompt against the worker's configured LLM.
 *
 *   GET  /v1/playground/config   provider and default model
 *   POST /v1/playground/run      { messages, variables?, placeholders?, model?, temperature?, maxTokens?, seed? }
 *
 * Prompt references in message contents are expanded before variables are filled.
 * Uses the same provider settings as the online evaluators
 * (GATELANE_JUDGE_PROVIDER / _API_KEY / _MODEL / _BASE_URL). Runs are not
 * recorded as traces, matching Langfuse's playground.
 */
import { Hono } from "hono";
import type { ChatMessage as LLMChatMessage } from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";
import { requireToken } from "./tracing-api.js";
import { ValidationError } from "./tracing-store.js";
import { judgeCallerFromEnv } from "./online-eval.js";
import { inferCostUsd } from "./pricing.js";
import { PromptNotFound, resolveReferences } from "./prompts-store.js";

export const playgroundApi = new Hono<{ Bindings: Env }>();
playgroundApi.use("/playground/*", requireToken);
playgroundApi.onError((err, c) => {
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  if (err instanceof PromptNotFound) return c.json({ error: `prompt reference: ${err.message}` }, 400);
  throw err;
});

const ROLES = new Set(["system", "user", "assistant"]);
const MAX_MESSAGES = 200;

type InMessage = { role?: unknown; content?: unknown; type?: unknown; name?: unknown };

/** Replace {{var}} with values; unknown variables are left as-is so they stay visible. */
export function compileTemplate(text: string, variables: Record<string, string>): string {
  return text.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => (key in variables ? variables[key]! : m));
}

/** Expand placeholders and fill variables; returns messages the LLM callers accept. */
export function compileMessages(
  messages: unknown,
  variables: Record<string, string> = {},
  placeholders: Record<string, unknown> = {},
): LLMChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) throw new ValidationError("messages must be a non-empty array");
  const out: LLMChatMessage[] = [];
  const push = (m: InMessage, where: string) => {
    if (typeof m.role !== "string" || !ROLES.has(m.role)) throw new ValidationError(`${where}: role must be system, user or assistant`);
    if (typeof m.content !== "string") throw new ValidationError(`${where}: content must be a string`);
    out.push({ role: m.role as LLMChatMessage["role"], content: compileTemplate(m.content, variables) });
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

playgroundApi.get("/playground/config", (c) => {
  const provider = (c.env.GATELANE_JUDGE_PROVIDER || "mock").toLowerCase();
  return c.json({ provider, defaultModel: c.env.GATELANE_JUDGE_MODEL || null, configured: provider === "mock" || !!c.env.GATELANE_JUDGE_API_KEY });
});

playgroundApi.post("/playground/run", async (c) => {
  const b = await c.req.json<Record<string, unknown>>();
  const placeholders = b.placeholders ?? {};
  if (typeof placeholders !== "object" || Array.isArray(placeholders)) throw new ValidationError("placeholders must be an object");
  // Prompt references (@@@langfusePrompt:…@@@) are expanded first, so a raw prompt version runs as it would in production.
  const raw = Array.isArray(b.messages)
    ? await Promise.all((b.messages as InMessage[]).map(async (m) =>
      m && typeof m.content === "string" ? { ...m, content: await resolveReferences(c.env, m.content) } : m))
    : b.messages;
  const messages = compileMessages(raw, stringRecord(b.variables, "variables"), placeholders as Record<string, unknown>);
  const temperature = optionalNumber(b.temperature, "temperature", 0, 2);
  const maxTokens = optionalNumber(b.maxTokens, "maxTokens", 1, 200_000);
  const seed = optionalNumber(b.seed, "seed", 0, Number.MAX_SAFE_INTEGER);
  const model = typeof b.model === "string" && b.model.trim() ? b.model.trim() : c.env.GATELANE_JUDGE_MODEL || "";

  let caller;
  try {
    caller = judgeCallerFromEnv(c.env);
  } catch (err) {
    return c.json({ error: `playground LLM is not configured: ${err instanceof Error ? err.message : String(err)}` }, 503);
  }
  const res = await caller.call({
    candidate_ref: "playground",
    model,
    messages,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
    ...(seed !== undefined ? { seed } : {}),
  });
  const tokensIn = res.tokens_in ?? null;
  const tokensOut = res.tokens_out ?? null;
  // Custom model prices (P3) win over the caller's built-in estimate.
  const inferred = model ? await inferCostUsd(c.env, model, tokensIn, tokensOut, new Date().toISOString()) : null;
  const error = res.finish_reason === "error" ? JSON.stringify(res.raw ?? {}).slice(0, 1000) : null;
  return c.json({
    output: res.content,
    model: model || null,
    provider: caller.provider,
    messages,
    latencyMs: Math.round(res.latency_ms),
    tokensIn,
    tokensOut,
    costUsd: inferred ?? res.cost_usd ?? null,
    finishReason: res.finish_reason ?? null,
    error,
  }, error ? 502 : 200);
});
