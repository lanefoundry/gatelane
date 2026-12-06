/**
 * Cost inference for generations that report tokens but no cost.
 *
 * Custom prices in `model_prices` (regex on the model name, latest
 * start_date wins) override the built-in table that the engine already uses
 * for replay cost estimates.
 */
import { PROVIDER_PRICING } from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";

type Price = { input: number; output: number };

const BUILTIN: Record<string, Price> = Object.assign({}, ...Object.values(PROVIDER_PRICING));

/** Built-in price for a model: exact, then without a provider prefix or ":variant" suffix. */
export function builtinPrice(model: string): Price | undefined {
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const base = bare.split(":")[0] ?? bare;
  return BUILTIN[model] ?? BUILTIN[bare] ?? BUILTIN[base];
}

async function customPrice(env: Env, model: string, at: string): Promise<Price | undefined> {
  const { results } = await env.DB.prepare(
    `SELECT model_pattern, input_per_million, output_per_million, start_date FROM model_prices
     WHERE start_date IS NULL OR start_date <= ?
     ORDER BY COALESCE(start_date, '') DESC, created_at DESC`,
  )
    .bind(at)
    .all<{ model_pattern: string; input_per_million: number; output_per_million: number }>();
  for (const r of results) {
    let re: RegExp;
    try {
      re = new RegExp(r.model_pattern, "i");
    } catch {
      continue;
    }
    if (re.test(model)) return { input: r.input_per_million, output: r.output_per_million };
  }
  return undefined;
}

export async function inferCostUsd(
  env: Env,
  model: string,
  tokensIn: number | null,
  tokensOut: number | null,
  at: string,
): Promise<number | null> {
  if (tokensIn == null && tokensOut == null) return null;
  const price = (await customPrice(env, model, at)) ?? builtinPrice(model);
  if (!price) return null;
  return ((tokensIn ?? 0) * price.input + (tokensOut ?? 0) * price.output) / 1_000_000;
}
