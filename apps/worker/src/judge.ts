/**
 * Judge resolution for online evaluators.
 *
 * Order: the evaluator's own LLM connection (`judgeProvider`, looked up in the
 * evaluator's project only) → the instance judge (`GATELANE_JUDGE_PROVIDER`:
 * openai | anthropic | workers-ai | mock) → "no judge configured".
 */
import {
  AnthropicCaller,
  MockLLMCaller,
  OpenAIChatCaller,
  type ChatMessage,
  type LLMCaller,
  type LLMRequest,
  type LLMResponse,
} from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";
import { ValidationError } from "./tracing-store.js";
import { chat, usageDetails, type Connection } from "./llm-chat.js";
import { loadConnection, modelsFor } from "./llm-connections.js";
import { inferCost } from "./pricing.js";

/** Default Workers AI judge model; override with GATELANE_JUDGE_MODEL or the evaluator's judgeModel. */
export const WORKERS_AI_DEFAULT_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";

const INSTANCE_PROVIDERS = "openai | anthropic | workers-ai | mock";

function response(
  request: LLMRequest,
  model: string,
  content: string,
  extra: { cost_usd: number; latency_ms: number; tokens_in?: number; tokens_out?: number; finish_reason: LLMResponse["finish_reason"]; raw?: unknown },
): LLMResponse {
  return {
    content,
    ...extra,
    toCapturedCall: ({ id, started_at, completed_at, span_kind }) => ({
      id,
      input: { prompt: request.messages.map((m) => ({ role: m.role, content: m.content })), model, metadata: request.metadata },
      output: { content },
      started_at,
      completed_at,
      cost_usd: extra.cost_usd,
      latency_ms: extra.latency_ms,
      ...(span_kind !== undefined ? { span_kind } : {}),
    }),
  };
}

/** Minimal view of the Workers AI binding: the full `Ai.run` overloads are model-keyed. */
interface AiRunner {
  run(model: string, inputs: Record<string, unknown>): Promise<unknown>;
}

/** Cost from the project's custom prices or the built-in table; 0 when the model has no price. */
async function priceOf(env: Env, projectId: string, model: string, details: Record<string, number> | null): Promise<number> {
  if (!details || !model) return 0;
  return (await inferCost(env, model, { tokensIn: null, tokensOut: null, details }, new Date().toISOString(), projectId))?.total ?? 0;
}

/** Judge over the Workers AI binding (`[ai] binding = "AI"`). */
export class WorkersAICaller implements LLMCaller {
  readonly provider = "workers-ai";
  constructor(
    private readonly env: Env,
    private readonly defaultModel: string,
    private readonly projectId = "default",
  ) {}

  async call(request: LLMRequest): Promise<LLMResponse> {
    const model = request.model || this.defaultModel;
    const started = Date.now();
    const ai = this.env.AI as unknown as AiRunner | undefined;
    if (!ai) throw new ValidationError('GATELANE_JUDGE_PROVIDER is "workers-ai" but the AI binding is missing: add `[ai] binding = "AI"` to wrangler.toml');
    let out: unknown;
    try {
      out = await ai.run(model, {
        messages: request.messages.map((m: ChatMessage) => ({ role: m.role, content: m.content })),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.max_tokens !== undefined ? { max_tokens: request.max_tokens } : {}),
      });
    } catch (err) {
      const msg = `workers-ai: ${err instanceof Error ? err.message : String(err)}`;
      return response(request, model, msg, { cost_usd: 0, latency_ms: Date.now() - started, finish_reason: "error" });
    }
    const o = (out ?? {}) as Record<string, unknown>;
    // Llama-style models answer { response, usage }; OpenAI-compatible ones { choices, usage }.
    const choices = o.choices as { message?: { content?: unknown } }[] | undefined;
    const raw = o.response ?? choices?.[0]?.message?.content ?? "";
    const content = typeof raw === "string" ? raw : JSON.stringify(raw);
    const usage = o.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    const tokensIn = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
    const tokensOut = typeof usage?.completion_tokens === "number" ? usage.completion_tokens : undefined;
    const details = tokensIn !== undefined || tokensOut !== undefined ? { input: tokensIn ?? 0, output: tokensOut ?? 0 } : null;
    return response(request, model, content, {
      cost_usd: await priceOf(this.env, this.projectId, model, details),
      latency_ms: Date.now() - started,
      ...(tokensIn !== undefined ? { tokens_in: tokensIn } : {}),
      ...(tokensOut !== undefined ? { tokens_out: tokensOut } : {}),
      finish_reason: "stop",
      raw: out,
    });
  }
}

/** Judge over a project's LLM connection, through the same client the Playground uses. */
export class ConnectionCaller implements LLMCaller {
  constructor(
    private readonly env: Env,
    private readonly projectId: string,
    readonly provider: string,
    private readonly conn: Connection,
    private readonly defaultModel: string,
  ) {}

  async call(request: LLMRequest): Promise<LLMResponse> {
    const model = request.model || this.defaultModel;
    const started = Date.now();
    try {
      const res = await chat(this.conn, {
        model,
        messages: request.messages.map((m) => ({ role: m.role, content: m.content })),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.max_tokens !== undefined ? { maxTokens: request.max_tokens } : {}),
      });
      const details = usageDetails(res.usage, this.conn.adapter);
      const cost = (await priceOf(this.env, this.projectId, res.model || model, details)) || (await priceOf(this.env, this.projectId, model, details));
      return response(request, model, res.content, {
        cost_usd: cost,
        latency_ms: Date.now() - started,
        ...(res.usage ? { tokens_in: res.usage.input, tokens_out: res.usage.output } : {}),
        finish_reason: "stop",
        raw: res,
      });
    } catch (err) {
      return response(request, model, err instanceof Error ? err.message : String(err), { cost_usd: 0, latency_ms: Date.now() - started, finish_reason: "error" });
    }
  }
}

/** Judge caller from the worker's GATELANE_JUDGE_* settings. */
export function judgeCallerFromEnv(env: Env, projectId = "default"): LLMCaller {
  // No silent mock: an unset provider would score every job with a fake reply and fail it
  // with an error that hides the real cause. "mock" must be chosen explicitly (tests, demos).
  if (!env.GATELANE_JUDGE_PROVIDER) {
    throw new ValidationError(
      `no judge configured: give the evaluator an LLM connection (judgeProvider) or set GATELANE_JUDGE_PROVIDER (${INSTANCE_PROVIDERS})`,
    );
  }
  const provider = env.GATELANE_JUDGE_PROVIDER.toLowerCase();
  const model = env.GATELANE_JUDGE_MODEL || undefined;
  switch (provider) {
    case "openai":
      if (!env.GATELANE_JUDGE_API_KEY) throw new ValidationError("GATELANE_JUDGE_API_KEY is not set");
      return new OpenAIChatCaller({
        apiKey: env.GATELANE_JUDGE_API_KEY,
        ...(env.GATELANE_JUDGE_BASE_URL ? { baseURL: env.GATELANE_JUDGE_BASE_URL } : {}),
        ...(model ? { defaultModel: model } : {}),
      });
    case "anthropic":
      if (!env.GATELANE_JUDGE_API_KEY) throw new ValidationError("GATELANE_JUDGE_API_KEY is not set");
      return new AnthropicCaller({
        apiKey: env.GATELANE_JUDGE_API_KEY,
        ...(env.GATELANE_JUDGE_BASE_URL ? { baseURL: env.GATELANE_JUDGE_BASE_URL } : {}),
        ...(model ? { defaultModel: model } : {}),
      });
    case "workers-ai":
      if (!env.AI) throw new ValidationError('GATELANE_JUDGE_PROVIDER is "workers-ai" but the AI binding is missing: add `[ai] binding = "AI"` to wrangler.toml');
      return new WorkersAICaller(env, model ?? WORKERS_AI_DEFAULT_MODEL, projectId);
    case "mock":
      return new MockLLMCaller({ quality: 0.9 });
    default:
      throw new ValidationError(`unsupported GATELANE_JUDGE_PROVIDER "${provider}" (expected ${INSTANCE_PROVIDERS})`);
  }
}

/** A judge ready to call: the caller, the model to ask for, and where it came from. */
export interface ResolvedJudge {
  caller: LLMCaller;
  model: string;
  /** `connection:<provider>` or `instance:<GATELANE_JUDGE_PROVIDER>`. */
  source: string;
}

/**
 * The judge for one evaluator. Its `judgeProvider` names an LLM connection of
 * the evaluator's own project; without one, the instance judge is used.
 * Throws ValidationError when neither is usable.
 */
export async function resolveJudge(
  env: Env,
  ev: { projectId: string; judgeProvider: string | null; judgeModel: string | null },
): Promise<ResolvedJudge> {
  if (ev.judgeProvider) {
    const found = await loadConnection(env, ev.projectId, ev.judgeProvider);
    if (!found) throw new ValidationError(`judge LLM connection "${ev.judgeProvider}" not found in this project`);
    const provider = String(found.row.provider);
    const model = ev.judgeModel || modelsFor(found.row)[0] || "";
    if (!model) throw new ValidationError(`judgeModel is required: LLM connection "${provider}" lists no models`);
    return { caller: new ConnectionCaller(env, ev.projectId, provider, found.conn, model), model, source: `connection:${provider}` };
  }
  const caller = judgeCallerFromEnv(env, ev.projectId);
  const provider = env.GATELANE_JUDGE_PROVIDER.toLowerCase();
  const model = ev.judgeModel || env.GATELANE_JUDGE_MODEL || (provider === "workers-ai" ? WORKERS_AI_DEFAULT_MODEL : "");
  return { caller, model, source: `instance:${provider}` };
}
