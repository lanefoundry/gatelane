/**
 * Cost inference for generations that report tokens but no cost.
 *
 * Custom prices in `model_prices` (regex on the model name, latest
 * start_date wins) override the built-in table that the engine already uses
 * for replay cost estimates.
 *
 * With usage buckets (as normalised in `usage.ts`), each bucket gets its own
 * price, like Langfuse: `input_cache_read` / `input_cached_tokens` at the cache-read price,
 * `input_cache_creation*` at the cache-write price, other `input*` buckets at
 * the input price and `output*` buckets (reasoning included) at the output
 * price. A missing cache price falls back to the input price.
 */
import { PROVIDER_PRICING, type ModelPrice } from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";

const BUILTIN: Record<string, ModelPrice> = Object.assign({}, ...Object.values(PROVIDER_PRICING));

/** Built-in price for a model: exact, then without a provider prefix, ":variant" or a dated suffix. */
export function builtinPrice(model: string): ModelPrice | undefined {
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const base = bare.split(":")[0] ?? bare;
  // claude-sonnet-4-5-20250929, gpt-5-mini-2025-08-07, gemini-3-flash-preview-09-2025
  const undated = base.replace(/-(\d{8}|\d{4}-\d{2}-\d{2}|\d{2}-\d{4})$/, "");
  return BUILTIN[model] ?? BUILTIN[bare] ?? BUILTIN[base] ?? BUILTIN[undated];
}

async function customPrice(env: Env, projectId: string, model: string, at: string): Promise<ModelPrice | undefined> {
  const { results } = await env.DB.prepare(
    `SELECT model_pattern, input_per_million, output_per_million, cache_read_per_million, cache_write_per_million, start_date
     FROM model_prices
     WHERE (project_id IS NULL OR project_id = ?) AND (start_date IS NULL OR start_date <= ?)
     ORDER BY (project_id IS NULL) ASC, COALESCE(start_date, '') DESC, created_at DESC`,
  )
    .bind(projectId, at)
    .all<{
      model_pattern: string;
      input_per_million: number;
      output_per_million: number;
      cache_read_per_million: number | null;
      cache_write_per_million: number | null;
    }>();
  for (const r of results) {
    let re: RegExp;
    try {
      re = new RegExp(r.model_pattern, "i");
    } catch {
      continue;
    }
    if (re.test(model)) {
      return {
        input: r.input_per_million,
        output: r.output_per_million,
        ...(r.cache_read_per_million != null ? { cacheRead: r.cache_read_per_million } : {}),
        ...(r.cache_write_per_million != null ? { cacheWrite: r.cache_write_per_million } : {}),
      };
    }
  }
  return undefined;
}

/** USD per token for one usage bucket, or null for buckets that are not token counts. */
function bucketPrice(key: string, p: ModelPrice): number | null {
  if (key === "total") return null;
  // input_cached_tokens: OpenAI prompt_tokens_details.cached_tokens, as split by usage.ts
  if (key === "input_cache_read" || key === "input_cached_tokens" || key === "cache_read_input_tokens") return (p.cacheRead ?? p.input) / 1e6;
  if (key.startsWith("input_cache_creation") || key === "cache_creation_input_tokens") return (p.cacheWrite ?? p.input) / 1e6;
  if (key.startsWith("input")) return p.input / 1e6;
  if (key.startsWith("output")) return p.output / 1e6;
  return null;
}

export interface InferredCost {
  total: number;
  /** Per-bucket cost in USD, plus `total`. */
  details: Record<string, number>;
}

export async function inferCost(
  env: Env,
  model: string,
  usage: { tokensIn: number | null; tokensOut: number | null; details?: Record<string, number> | null },
  at: string,
  projectId = "default",
): Promise<InferredCost | null> {
  const buckets =
    usage.details && Object.keys(usage.details).some((k) => k !== "total")
      ? usage.details
      : usage.tokensIn == null && usage.tokensOut == null
        ? null
        : { input: usage.tokensIn ?? 0, output: usage.tokensOut ?? 0 };
  if (!buckets) return null;
  const price = (await customPrice(env, projectId, model, at)) ?? builtinPrice(model);
  if (!price) return null;
  const details: Record<string, number> = {};
  let total = 0;
  for (const [k, n] of Object.entries(buckets)) {
    const per = bucketPrice(k, price);
    if (per === null || typeof n !== "number" || !Number.isFinite(n)) continue;
    details[k] = n * per;
    total += n * per;
  }
  return { total, details: { ...details, total } };
}

export async function inferCostUsd(
  env: Env,
  model: string,
  tokensIn: number | null,
  tokensOut: number | null,
  at: string,
): Promise<number | null> {
  return (await inferCost(env, model, { tokensIn, tokensOut }, at))?.total ?? null;
}
