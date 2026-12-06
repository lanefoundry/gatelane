/**
 * Usage normalization to Langfuse-style usage details.
 *
 * Buckets are mutually exclusive: `input` excludes `input_*` buckets and
 * `output` excludes `output_*` buckets; `total` is the sum, filled in when
 * missing. tokensIn / tokensOut are the per-direction totals.
 */
export type UsageDetails = Record<string, number>;

export interface NormalizedUsage {
  details: UsageDetails | null;
  tokensIn: number | null;
  tokensOut: number | null;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const toNum = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

const OPENAI_KEYS = new Set(["prompt_tokens", "completion_tokens", "total_tokens", "prompt_tokens_details", "completion_tokens_details"]);
const LEGACY_KEYS: Record<string, string> = {
  promptTokens: "input",
  completionTokens: "output",
  totalTokens: "total",
  inputTokens: "input",
  outputTokens: "output",
};

function subtractDetails(details: unknown, base: number, prefix: string, out: UsageDetails): number {
  let rest = base;
  if (details && typeof details === "object") {
    for (const [k, v] of Object.entries(details as Record<string, unknown>)) {
      const n = toNum(v);
      if (n === undefined || n === 0) continue;
      out[`${prefix}_${k}`] = n;
      rest -= n;
    }
  }
  return Math.max(0, rest);
}

/** Finalize a bucket map: drop non-numbers, add `total`, compute per-direction totals. */
export function finalizeUsage(raw: Record<string, unknown>): NormalizedUsage {
  const details: UsageDetails = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = toNum(v);
    if (n !== undefined) details[k] = n;
  }
  const keys = Object.keys(details).filter((k) => k !== "total");
  if (keys.length === 0 && !isNum(details.total)) return { details: null, tokensIn: null, tokensOut: null };
  const sumOf = (pred: (k: string) => boolean) => {
    const ks = keys.filter(pred);
    return ks.length ? ks.reduce((a, k) => a + details[k]!, 0) : null;
  };
  const tokensIn = sumOf((k) => k === "input" || k.startsWith("input_"));
  const tokensOut = sumOf((k) => k === "output" || k.startsWith("output_"));
  if (!isNum(details.total) && keys.length) details.total = keys.reduce((a, k) => a + details[k]!, 0);
  return { details, tokensIn, tokensOut };
}

/**
 * Normalize a usage object from the ingestion API: Langfuse flat buckets
 * (stored as given), the OpenAI usage schema (details split out of
 * prompt / completion), or legacy camelCase token counts.
 */
export function normalizeUsage(u: Record<string, unknown> | null | undefined): NormalizedUsage {
  if (!u) return { details: null, tokensIn: null, tokensOut: null };
  const keys = Object.keys(u);
  if (keys.length && keys.every((k) => OPENAI_KEYS.has(k))) {
    const out: UsageDetails = {};
    const prompt = toNum(u.prompt_tokens);
    const completion = toNum(u.completion_tokens);
    if (prompt !== undefined) out.input = subtractDetails(u.prompt_tokens_details, prompt, "input", out);
    if (completion !== undefined) out.output = subtractDetails(u.completion_tokens_details, completion, "output", out);
    const total = toNum(u.total_tokens);
    if (total !== undefined) out.total = total;
    return finalizeUsage(out);
  }
  const flat: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(u)) {
    if (k === "unit" || k === "inputCost" || k === "outputCost" || k === "totalCost") continue;
    flat[LEGACY_KEYS[k] ?? k] = v;
  }
  return finalizeUsage(flat);
}

/**
 * Usage from OTel span attributes. GenAI semconv / OpenInference report the
 * full input and output counts; cache and reasoning counts are split out so
 * the buckets do not overlap.
 */
export function usageFromOtelAttributes(first: (keys: string[]) => unknown): NormalizedUsage {
  const input = toNum(first(["gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt"]));
  const output = toNum(first(["gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion"]));
  const cacheRead = toNum(first(["gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens", "llm.token_count.prompt_details.cache_read"]));
  const cacheWrite = toNum(first(["gen_ai.usage.cache_creation.input_tokens", "gen_ai.usage.cache_creation_input_tokens", "llm.token_count.prompt_details.cache_write"]));
  const reasoning = toNum(first(["gen_ai.usage.reasoning.output_tokens", "gen_ai.usage.reasoning_tokens", "llm.token_count.completion_details.reasoning"]));
  const out: UsageDetails = {};
  if (input !== undefined) out.input = Math.max(0, input - (cacheRead ?? 0) - (cacheWrite ?? 0));
  if (cacheRead) out.input_cache_read = cacheRead;
  if (cacheWrite) out.input_cache_creation = cacheWrite;
  if (output !== undefined) out.output = Math.max(0, output - (reasoning ?? 0));
  if (reasoning) out.output_reasoning = reasoning;
  return finalizeUsage(out);
}

/** Cost details in USD; returns the total too (explicit `total` wins over the sum). */
export function normalizeCost(c: Record<string, unknown> | null | undefined): { details: UsageDetails | null; total: number | null } {
  if (!c) return { details: null, total: null };
  const details: UsageDetails = {};
  for (const [k, v] of Object.entries(c)) {
    const n = toNum(v);
    if (n !== undefined) details[k] = n;
  }
  const parts = Object.keys(details).filter((k) => k !== "total");
  if (!parts.length && !isNum(details.total)) return { details: null, total: null };
  if (!isNum(details.total)) details.total = parts.reduce((a, k) => a + details[k]!, 0);
  return { details, total: details.total };
}

export const USAGE_ATTRIBUTE_KEYS = [
  "gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt",
  "gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion",
  "gen_ai.usage.cache_read.input_tokens", "gen_ai.usage.cache_read_input_tokens", "llm.token_count.prompt_details.cache_read",
  "gen_ai.usage.cache_creation.input_tokens", "gen_ai.usage.cache_creation_input_tokens", "llm.token_count.prompt_details.cache_write",
  "gen_ai.usage.reasoning.output_tokens", "gen_ai.usage.reasoning_tokens", "llm.token_count.completion_details.reasoning",
  "llm.token_count.total", "gen_ai.usage.total_tokens",
];
