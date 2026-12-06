/**
 * Online LLM-as-judge evaluators.
 *
 * The cron trigger (and POST /v1/evaluators/:id/run) picks traces that match
 * an evaluator's filter, samples them deterministically, asks the judge model
 * to score each one and writes the result as an EVAL score. Every considered
 * trace gets an `evaluator_jobs` row, so a trace is judged at most once per
 * evaluator and skipped samples are not reconsidered.
 */
import {
  AnthropicCaller,
  MockLLMCaller,
  OpenAIChatCaller,
  type LLMCaller,
} from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";
import { getTrace, insertScore, type ScoreDataType } from "./tracing-store.js";

export interface EvaluatorFilter {
  name?: string;
  tags?: string[];
  environment?: string;
  userId?: string;
  sessionId?: string;
}

export interface Evaluator {
  id: string;
  name: string;
  enabled: boolean;
  filter: EvaluatorFilter;
  samplingRate: number;
  delaySeconds: number;
  prompt: string;
  scoreName: string;
  scoreDataType: ScoreDataType;
  judgeModel: string | null;
  maxPerRun: number;
  createdAt: string;
}

type Row = Record<string, unknown>;

export function rowToEvaluator(r: Row): Evaluator {
  let filter: EvaluatorFilter = {};
  try {
    filter = JSON.parse(String(r.filter ?? "{}")) as EvaluatorFilter;
  } catch {
    // keep empty filter
  }
  return {
    id: String(r.id),
    name: String(r.name),
    enabled: Number(r.enabled) === 1,
    filter,
    samplingRate: Number(r.sampling_rate),
    delaySeconds: Number(r.delay_seconds),
    prompt: String(r.prompt),
    scoreName: String(r.score_name),
    scoreDataType: String(r.score_data_type) as ScoreDataType,
    judgeModel: (r.judge_model as string | null) ?? null,
    maxPerRun: Number(r.max_per_run),
    createdAt: String(r.created_at),
  };
}

/**
 * Deterministic sample in [0, 1) per (evaluator, trace): FNV-1a 32-bit plus
 * the murmur3 finalizer. Without the finalizer, ids that differ only in the
 * last characters cluster and the sampled share drifts from the rate.
 */
export function sampleFraction(evaluatorId: string, traceId: string): number {
  let h = 0x811c9dc5;
  const s = `${evaluatorId}:${traceId}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 0x1_0000_0000;
}

/** Judge caller from the worker's GATELANE_JUDGE_* settings. */
export function judgeCallerFromEnv(env: Env): LLMCaller {
  const provider = (env.GATELANE_JUDGE_PROVIDER || "mock").toLowerCase();
  const model = env.GATELANE_JUDGE_MODEL || undefined;
  switch (provider) {
    case "openai":
      if (!env.GATELANE_JUDGE_API_KEY) throw new Error("GATELANE_JUDGE_API_KEY is not set");
      return new OpenAIChatCaller({
        apiKey: env.GATELANE_JUDGE_API_KEY,
        ...(env.GATELANE_JUDGE_BASE_URL ? { baseURL: env.GATELANE_JUDGE_BASE_URL } : {}),
        ...(model ? { defaultModel: model } : {}),
      });
    case "anthropic":
      if (!env.GATELANE_JUDGE_API_KEY) throw new Error("GATELANE_JUDGE_API_KEY is not set");
      return new AnthropicCaller({
        apiKey: env.GATELANE_JUDGE_API_KEY,
        ...(env.GATELANE_JUDGE_BASE_URL ? { baseURL: env.GATELANE_JUDGE_BASE_URL } : {}),
        ...(model ? { defaultModel: model } : {}),
      });
    case "mock":
      return new MockLLMCaller({ quality: 0.9 });
    default:
      throw new Error(`unsupported GATELANE_JUDGE_PROVIDER "${provider}" (expected openai | anthropic | mock)`);
  }
}

const stringify = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v, null, 2));

/** Fill {{input}}, {{output}}, {{metadata}}, {{name}}, {{tags}} in an evaluator prompt. */
export function renderPrompt(template: string, trace: Record<string, unknown>): string {
  const vars: Record<string, string> = {
    input: stringify(trace.input),
    output: stringify(trace.output),
    metadata: stringify(trace.metadata),
    name: stringify(trace.name),
    tags: stringify(trace.tags),
  };
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => (key in vars ? vars[key]! : m));
}

const OUTPUT_INSTRUCTIONS: Record<ScoreDataType, string> = {
  NUMERIC: 'Respond with only a JSON object: {"score": <number between 0 and 1>, "reasoning": "<one or two sentences>"}',
  BOOLEAN: 'Respond with only a JSON object: {"score": true or false, "reasoning": "<one or two sentences>"}',
  CATEGORICAL: 'Respond with only a JSON object: {"score": "<category label>", "reasoning": "<one or two sentences>"}',
};

/** Pull {"score", "reasoning"} out of a judge reply, tolerating code fences and prose around it. */
export function parseJudgeReply(
  text: string,
  dataType: ScoreDataType,
): { value: number | string | boolean; reasoning: string } {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`judge reply has no JSON object: ${text.slice(0, 200)}`);
  let parsed: { score?: unknown; reasoning?: unknown };
  try {
    parsed = JSON.parse(match[0]) as { score?: unknown; reasoning?: unknown };
  } catch {
    throw new Error(`judge reply is not valid JSON: ${match[0].slice(0, 200)}`);
  }
  const reasoning = typeof parsed.reasoning === "string" ? parsed.reasoning : "";
  const s = parsed.score;
  if (dataType === "NUMERIC") {
    const n = typeof s === "string" ? Number(s) : s;
    if (typeof n !== "number" || !Number.isFinite(n)) throw new Error(`judge score is not a number: ${String(s)}`);
    return { value: n, reasoning };
  }
  if (dataType === "BOOLEAN") {
    if (typeof s === "boolean") return { value: s, reasoning };
    if (s === "true" || s === 1) return { value: true, reasoning };
    if (s === "false" || s === 0) return { value: false, reasoning };
    throw new Error(`judge score is not a boolean: ${String(s)}`);
  }
  if (typeof s !== "string" || !s) throw new Error(`judge score is not a category: ${String(s)}`);
  return { value: s, reasoning };
}

/** Candidate traces for an evaluator that have no job row yet. */
async function candidateTraces(env: Env, ev: Evaluator, since: string, until: string, limit: number): Promise<string[]> {
  const clauses = [
    "t.timestamp >= ?",
    "t.timestamp <= ?",
    // New traces, plus failed ones that still have retries left (judge outages are often transient).
    `(j.trace_id IS NULL OR (j.status = 'ERROR' AND j.attempts < ${MAX_ATTEMPTS}))`,
  ];
  const params: unknown[] = [ev.id, since, until];
  const f = ev.filter;
  if (f.name) { clauses.push("t.name = ?"); params.push(f.name); }
  if (f.environment) { clauses.push("t.environment = ?"); params.push(f.environment); }
  if (f.userId) { clauses.push("t.user_id = ?"); params.push(f.userId); }
  if (f.sessionId) { clauses.push("t.session_id = ?"); params.push(f.sessionId); }
  for (const tag of f.tags ?? []) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(t.tags) WHERE json_each.value = ?)");
    params.push(tag);
  }
  const { results } = await env.DB.prepare(
    `SELECT t.id FROM traces t
     LEFT JOIN evaluator_jobs j ON j.evaluator_id = ? AND j.trace_id = t.id
     WHERE ${clauses.join(" AND ")}
     ORDER BY t.timestamp ASC LIMIT ?`,
  )
    .bind(...params, limit)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** A trace whose judge call failed is retried on later runs until this many attempts. */
export const MAX_ATTEMPTS = 3;

async function recordJob(env: Env, evaluatorId: string, traceId: string, status: string, scoreId?: string, error?: string) {
  await env.DB.prepare(
    `INSERT INTO evaluator_jobs (evaluator_id, trace_id, status, score_id, error) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (evaluator_id, trace_id) DO UPDATE SET
       status = excluded.status, score_id = excluded.score_id, error = excluded.error,
       attempts = evaluator_jobs.attempts + 1, created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(evaluatorId, traceId, status, scoreId ?? null, error ?? null)
    .run();
}

export interface RunSummary {
  evaluatorId: string;
  scored: number;
  skipped: number;
  failed: number;
}

/**
 * Run one evaluator over pending traces. `since` defaults to the evaluator's
 * creation time (new traces only); pass an earlier time to backfill.
 */
export async function runEvaluator(
  env: Env,
  ev: Evaluator,
  caller: LLMCaller,
  opts: { since?: string; now?: Date } = {},
): Promise<RunSummary> {
  const now = opts.now ?? new Date();
  const until = new Date(now.getTime() - ev.delaySeconds * 1000).toISOString();
  const since = opts.since ?? ev.createdAt;
  const summary: RunSummary = { evaluatorId: ev.id, scored: 0, skipped: 0, failed: 0 };

  // Over-fetch so sampled-out traces don't starve the run.
  const ids = await candidateTraces(env, ev, since, until, ev.maxPerRun * 4);
  for (const traceId of ids) {
    if (summary.scored + summary.failed >= ev.maxPerRun) break;
    // Retries were already sampled in on their first attempt.
    const retry = await env.DB.prepare("SELECT 1 FROM evaluator_jobs WHERE evaluator_id = ? AND trace_id = ?")
      .bind(ev.id, traceId).first();
    if (!retry && sampleFraction(ev.id, traceId) >= ev.samplingRate) {
      await recordJob(env, ev.id, traceId, "SKIPPED");
      summary.skipped++;
      continue;
    }
    try {
      const trace = await getTrace(env, traceId);
      if (!trace) throw new Error("trace disappeared");
      const res = await caller.call({
        candidate_ref: `judge:${ev.name}`,
        model: ev.judgeModel ?? env.GATELANE_JUDGE_MODEL ?? "",
        messages: [
          { role: "system", content: `You are an evaluator. ${OUTPUT_INSTRUCTIONS[ev.scoreDataType]}` },
          { role: "user", content: renderPrompt(ev.prompt, trace) },
        ],
        temperature: 0,
      });
      if (res.finish_reason === "error") throw new Error(`judge call failed: ${res.content.slice(0, 200)}`);
      const { value, reasoning } = parseJudgeReply(res.content, ev.scoreDataType);
      const scoreId = await insertScore(env, {
        traceId,
        name: ev.scoreName,
        value,
        dataType: ev.scoreDataType,
        source: "EVAL",
        comment: reasoning || null,
        author: `evaluator:${ev.name}`,
        metadata: { evaluatorId: ev.id, judgeModel: ev.judgeModel ?? env.GATELANE_JUDGE_MODEL ?? null, judgeCostUsd: res.cost_usd },
      });
      await recordJob(env, ev.id, traceId, "COMPLETED", scoreId);
      summary.scored++;
    } catch (err) {
      await recordJob(env, ev.id, traceId, "ERROR", undefined, err instanceof Error ? err.message : String(err));
      summary.failed++;
    }
  }
  return summary;
}

/** Cron entry point: run every enabled evaluator once. */
export async function runOnlineEvaluators(env: Env, caller?: LLMCaller): Promise<RunSummary[]> {
  const { results } = await env.DB.prepare("SELECT * FROM evaluators WHERE enabled = 1").all<Row>();
  if (results.length === 0) return [];
  const judge = caller ?? judgeCallerFromEnv(env);
  const out: RunSummary[] = [];
  for (const r of results) out.push(await runEvaluator(env, rowToEvaluator(r), judge));
  return out;
}
