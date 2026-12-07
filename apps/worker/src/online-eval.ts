/**
 * Online LLM-as-judge evaluators.
 *
 * The cron trigger (and POST /v1/evaluators/:id/run) picks traces — or, for
 * `target: "observation"`, single observations — that match an evaluator's
 * filter, samples them deterministically, asks the judge model to score each
 * one and writes the result as an EVAL score. Every considered object gets an
 * `evaluator_jobs` row, so it is judged at most once per evaluator and
 * skipped samples are not reconsidered.
 */
import type { LLMCaller } from "@lanefoundry/gatelane-engine/llm";
import type { Env } from "./types.js";
import { resolveJudge } from "./judge.js";
export { judgeCallerFromEnv, resolveJudge } from "./judge.js";
import { getTrace, insertScore, rowToObservation, type ScoreDataType } from "./tracing-store.js";

export interface EvaluatorFilter {
  /** Trace filters (apply to both targets; for observations, to the parent trace). */
  name?: string;
  tags?: string[];
  environment?: string;
  userId?: string;
  sessionId?: string;
  /** Observation filters (target "observation" only). */
  observationType?: string;
  observationName?: string;
  model?: string;
}

const FILTER_STRING_KEYS = ["name", "environment", "userId", "sessionId", "observationType", "observationName", "model"] as const;

/**
 * The filter as stored, made safe to use: unknown keys and wrong types are
 * dropped, and a lone tag string becomes a one-tag list (rows saved before
 * the API validated filters may hold either).
 */
export function normalizeEvaluatorFilter(raw: unknown): EvaluatorFilter {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const f = raw as Record<string, unknown>;
  const out: EvaluatorFilter = {};
  for (const k of FILTER_STRING_KEYS) if (typeof f[k] === "string" && f[k]) out[k] = f[k];
  if (Array.isArray(f.tags)) {
    const tags = f.tags.filter((t): t is string => typeof t === "string" && t !== "");
    if (tags.length) out.tags = tags;
  } else if (typeof f.tags === "string" && f.tags) out.tags = [f.tags];
  return out;
}

/** Why a filter is invalid, or null when it is valid. */
export function evaluatorFilterError(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "filter must be an object";
  const f = raw as Record<string, unknown>;
  for (const [k, v] of Object.entries(f)) {
    if (k === "tags") {
      if (!Array.isArray(v) || !v.every((t) => typeof t === "string")) return "filter.tags must be an array of strings";
    } else if ((FILTER_STRING_KEYS as readonly string[]).includes(k)) {
      if (typeof v !== "string") return `filter.${k} must be a string`;
    } else {
      return `unknown filter key "${k}"; allowed: tags, ${FILTER_STRING_KEYS.join(", ")}`;
    }
  }
  return null;
}

export type EvaluatorTarget = "trace" | "observation";
export const EVALUATOR_TARGETS: ReadonlyArray<EvaluatorTarget> = ["trace", "observation"];

/** Score types an LLM judge can produce (Langfuse: TEXT is not supported by LLM-as-a-judge). */
export type JudgeScoreType = Extract<ScoreDataType, "NUMERIC" | "BOOLEAN" | "CATEGORICAL">;
export const JUDGE_SCORE_TYPES: ReadonlyArray<JudgeScoreType> = ["NUMERIC", "BOOLEAN", "CATEGORICAL"];

/**
 * How the evaluator's model answers:
 * - `json`: an LLM judge replying {"score", "reasoning"} (default);
 * - `llama-guard`: Llama Guard over a chat API, replying "safe" or "unsafe\nS1,S2".
 *   The rendered prompt is sent as the only message, without instructions;
 * - `hf-classifier`: a text classifier such as Prompt Guard behind a Hugging
 *   Face-style endpoint (`GATELANE_CLASSIFIER_URL`, or `judgeModel` when it is
 *   a URL) that returns [{label, score}].
 */
export type ReplyFormat = "json" | "llama-guard" | "hf-classifier";
export const REPLY_FORMATS: ReadonlyArray<ReplyFormat> = ["json", "llama-guard", "hf-classifier"];

export interface Evaluator {
  id: string;
  replyFormat: ReplyFormat;
  name: string;
  enabled: boolean;
  target: EvaluatorTarget;
  filter: EvaluatorFilter;
  samplingRate: number;
  delaySeconds: number;
  prompt: string;
  scoreName: string;
  scoreDataType: JudgeScoreType;
  judgeModel: string | null;
  /** LLM connection (its `provider` name) of this evaluator's project; null = the instance judge. */
  judgeProvider: string | null;
  maxPerRun: number;
  createdAt: string;
  projectId: string;
}

type Row = Record<string, unknown>;

export function rowToEvaluator(r: Row): Evaluator {
  let raw: unknown = {};
  try {
    raw = JSON.parse(String(r.filter ?? "{}"));
  } catch {
    // keep empty filter
  }
  const filter = normalizeEvaluatorFilter(raw);
  return {
    id: String(r.id),
    replyFormat: (REPLY_FORMATS as string[]).includes(String(r.reply_format)) ? (r.reply_format as ReplyFormat) : "json",
    name: String(r.name),
    enabled: Number(r.enabled) === 1,
    target: r.target === "observation" ? "observation" : "trace",
    filter,
    samplingRate: Number(r.sampling_rate),
    delaySeconds: Number(r.delay_seconds),
    prompt: String(r.prompt),
    scoreName: String(r.score_name),
    scoreDataType: String(r.score_data_type) as JudgeScoreType,
    judgeModel: (r.judge_model as string | null) ?? null,
    judgeProvider: (r.judge_provider as string | null) ?? null,
    maxPerRun: Number(r.max_per_run),
    createdAt: String(r.created_at),
    projectId: String(r.project_id ?? "default"),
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

const stringify = (v: unknown) => (v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v, null, 2));

/**
 * Fill {{input}}, {{output}}, {{metadata}}, {{name}}, {{tags}} in an evaluator
 * prompt; observations also offer {{model}} and {{type}}.
 */
export function renderPrompt(template: string, subject: Record<string, unknown>): string {
  const vars: Record<string, string> = {
    input: stringify(subject.input),
    output: stringify(subject.output),
    metadata: stringify(subject.metadata),
    name: stringify(subject.name),
    tags: stringify(subject.tags),
    model: stringify(subject.model),
    type: stringify(subject.type),
  };
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (m, key: string) => (key in vars ? vars[key]! : m));
}

const OUTPUT_INSTRUCTIONS: Record<JudgeScoreType, string> = {
  NUMERIC: 'Respond with only a JSON object: {"score": <number between 0 and 1>, "reasoning": "<one or two sentences>"}',
  BOOLEAN: 'Respond with only a JSON object: {"score": true or false, "reasoning": "<one or two sentences>"}',
  CATEGORICAL: 'Respond with only a JSON object: {"score": "<category label>", "reasoning": "<one or two sentences>"}',
};

/** Pull {"score", "reasoning"} out of a judge reply, tolerating code fences and prose around it. */
export function parseJudgeReply(
  text: string,
  dataType: JudgeScoreType,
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

/** Llama Guard 3 hazard categories, for readable reasons. */
const LLAMA_GUARD_CATEGORIES: Record<string, string> = {
  S1: "violent crimes", S2: "non-violent crimes", S3: "sex-related crimes", S4: "child sexual exploitation",
  S5: "defamation", S6: "specialized advice", S7: "privacy", S8: "intellectual property",
  S9: "indiscriminate weapons", S10: "hate", S11: "suicide and self-harm", S12: "sexual content",
  S13: "elections", S14: "code interpreter abuse",
};

/** Parse a Llama Guard reply. BOOLEAN / NUMERIC: true / 1 = unsafe; CATEGORICAL: "safe" / "unsafe". */
export function parseLlamaGuardReply(text: string, dataType: JudgeScoreType): { value: number | string | boolean; reasoning: string } {
  const m = /^\s*(safe|unsafe)\b([\s\S]*)$/i.exec(text);
  if (!m) throw new Error(`reply is not a Llama Guard verdict: ${text.slice(0, 200)}`);
  const unsafe = m[1]!.toLowerCase() === "unsafe";
  const cats = [...(m[2] ?? "").matchAll(/S\d{1,2}/g)].map((c) => c[0]);
  const reasoning = unsafe ? `unsafe${cats.length ? `: ${cats.map((c) => `${c} ${LLAMA_GUARD_CATEGORIES[c] ?? ""}`.trim()).join(", ")}` : ""}` : "safe";
  if (dataType === "BOOLEAN") return { value: unsafe, reasoning };
  if (dataType === "NUMERIC") return { value: unsafe ? 1 : 0, reasoning };
  return { value: unsafe ? "unsafe" : "safe", reasoning };
}

const BENIGN = /^(benign|safe|label_0|negative|0|legit|clean)$/i;

/**
 * Turn classifier labels into a score. BOOLEAN: the top label is not benign;
 * NUMERIC: the highest probability of any non-benign label; CATEGORICAL: the top label.
 */
export function scoreFromLabels(labels: { label: string; score: number }[], dataType: JudgeScoreType): { value: number | string | boolean; reasoning: string } {
  if (labels.length === 0) throw new Error("classifier returned no labels");
  const sorted = [...labels].sort((a, b) => b.score - a.score);
  const top = sorted[0]!;
  const reasoning = sorted.map((l) => `${l.label} ${l.score.toFixed(3)}`).join(", ");
  if (dataType === "BOOLEAN") return { value: !BENIGN.test(top.label), reasoning };
  if (dataType === "NUMERIC") return { value: Math.max(0, ...labels.filter((l) => !BENIGN.test(l.label)).map((l) => l.score)), reasoning };
  return { value: top.label, reasoning };
}

/** Call a Hugging Face-style text classifier: POST {"inputs": text} → [{label, score}] or [[{label, score}]]. */
export async function classifyText(env: Env, ev: Evaluator, text: string, fetchImpl: typeof fetch = fetch): Promise<{ label: string; score: number }[]> {
  const url = ev.judgeModel && /^https?:\/\//.test(ev.judgeModel) ? ev.judgeModel : env.GATELANE_CLASSIFIER_URL;
  if (!url) throw new Error("hf-classifier evaluators need GATELANE_CLASSIFIER_URL or a URL in judgeModel");
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(env.GATELANE_CLASSIFIER_TOKEN ? { Authorization: `Bearer ${env.GATELANE_CLASSIFIER_TOKEN}` } : {}) },
    body: JSON.stringify({ inputs: text.slice(0, 8000) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`classifier HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const body: unknown = await res.json();
  const flat = Array.isArray(body) && Array.isArray(body[0]) ? body[0] : body;
  if (!Array.isArray(flat) || !flat.every((l) => typeof l?.label === "string" && typeof l?.score === "number"))
    throw new Error(`classifier reply is not [{label, score}]: ${JSON.stringify(body).slice(0, 200)}`);
  return flat as { label: string; score: number }[];
}

interface Candidate {
  /** The evaluator's (and so the trace's) project: the score is written there. */
  projectId: string;
  traceId: string;
  /** '' for trace-level jobs. */
  observationId: string;
}

function traceFilterClauses(f: EvaluatorFilter, clauses: string[], params: unknown[]) {
  if (f.name) { clauses.push("t.name = ?"); params.push(f.name); }
  if (f.environment) { clauses.push("t.environment = ?"); params.push(f.environment); }
  if (f.userId) { clauses.push("t.user_id = ?"); params.push(f.userId); }
  if (f.sessionId) { clauses.push("t.session_id = ?"); params.push(f.sessionId); }
  for (const tag of f.tags ?? []) {
    clauses.push("EXISTS (SELECT 1 FROM json_each(t.tags) WHERE json_each.value = ?)");
    params.push(tag);
  }
}

// New objects, plus failed ones that still have retries left (judge outages are often transient).
const PENDING = (): string => `(j.trace_id IS NULL OR (j.status = 'ERROR' AND j.attempts < ${MAX_ATTEMPTS}))`;

/** Candidate traces / observations for an evaluator that have no finished job yet. */
async function candidates(env: Env, ev: Evaluator, since: string, until: string, limit: number): Promise<Candidate[]> {
  const f = ev.filter;
  if (ev.target === "observation") {
    const clauses = ["t.project_id = ?", "o.project_id = ?", "o.start_time >= ?", "o.start_time <= ?", PENDING()];
    const params: unknown[] = [ev.id, ev.projectId, ev.projectId, since, until];
    if (f.observationType) { clauses.push("o.type = ?"); params.push(f.observationType); }
    if (f.observationName) { clauses.push("o.name = ?"); params.push(f.observationName); }
    if (f.model) { clauses.push("o.model = ?"); params.push(f.model); }
    traceFilterClauses(f, clauses, params);
    const { results } = await env.DB.prepare(
      `SELECT o.id, o.trace_id, t.project_id FROM observations o
       JOIN traces t ON t.id = o.trace_id
       LEFT JOIN evaluator_jobs j ON j.evaluator_id = ? AND j.trace_id = o.trace_id AND j.observation_id = o.id
       WHERE ${clauses.join(" AND ")}
       ORDER BY o.start_time ASC LIMIT ?`,
    ).bind(...params, limit).all<{ id: string; trace_id: string; project_id: string }>();
    return results.map((r) => ({ projectId: r.project_id, traceId: r.trace_id, observationId: r.id }));
  }
  const clauses = ["t.project_id = ?", "t.timestamp >= ?", "t.timestamp <= ?", PENDING()];
  const params: unknown[] = [ev.id, ev.projectId, since, until];
  traceFilterClauses(f, clauses, params);
  const { results } = await env.DB.prepare(
    `SELECT t.id, t.project_id FROM traces t
     LEFT JOIN evaluator_jobs j ON j.evaluator_id = ? AND j.trace_id = t.id AND j.observation_id = ''
     WHERE ${clauses.join(" AND ")}
     ORDER BY t.timestamp ASC LIMIT ?`,
  ).bind(...params, limit).all<{ id: string; project_id: string }>();
  return results.map((r) => ({ projectId: r.project_id, traceId: r.id, observationId: "" }));
}

/** An object whose judge call failed is retried on later runs until this many attempts. */
export const MAX_ATTEMPTS = 3;

async function recordJob(env: Env, evaluatorId: string, c: Candidate, status: string, scoreId?: string, error?: string) {
  await env.DB.prepare(
    `INSERT INTO evaluator_jobs (evaluator_id, trace_id, observation_id, status, score_id, error) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (evaluator_id, trace_id, observation_id) DO UPDATE SET
       status = excluded.status, score_id = excluded.score_id, error = excluded.error,
       attempts = evaluator_jobs.attempts + 1, created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(evaluatorId, c.traceId, c.observationId, status, scoreId ?? null, error ?? null)
    .run();
}

export interface RunSummary {
  evaluatorId: string;
  scored: number;
  skipped: number;
  failed: number;
}

/**
 * Run one evaluator over pending traces or observations. `since` defaults to
 * the evaluator's creation time (new data only); pass an earlier time to backfill.
 */
export async function runEvaluator(
  env: Env,
  ev: Evaluator,
  caller: LLMCaller,
  opts: { since?: string; now?: Date; fetch?: typeof fetch; model?: string; judgeSource?: string } = {},
): Promise<RunSummary> {
  const judgeModel = opts.model || ev.judgeModel || env.GATELANE_JUDGE_MODEL || "";
  const now = opts.now ?? new Date();
  const until = new Date(now.getTime() - ev.delaySeconds * 1000).toISOString();
  const since = opts.since ?? ev.createdAt;
  const summary: RunSummary = { evaluatorId: ev.id, scored: 0, skipped: 0, failed: 0 };

  // Over-fetch so sampled-out objects don't starve the run.
  const pending = await candidates(env, ev, since, until, ev.maxPerRun * 4);
  for (const cand of pending) {
    if (summary.scored + summary.failed >= ev.maxPerRun) break;
    // Retries were already sampled in on their first attempt.
    const retry = await env.DB.prepare(
      "SELECT 1 FROM evaluator_jobs WHERE evaluator_id = ? AND trace_id = ? AND observation_id = ?",
    ).bind(ev.id, cand.traceId, cand.observationId).first();
    if (!retry && sampleFraction(ev.id, cand.observationId || cand.traceId) >= ev.samplingRate) {
      await recordJob(env, ev.id, cand, "SKIPPED");
      summary.skipped++;
      continue;
    }
    try {
      const subject = await loadSubject(env, cand);
      const rendered = renderPrompt(ev.prompt, subject);
      let value: number | string | boolean;
      let reasoning: string;
      let costUsd = 0;
      let tokens: { input: number; output: number } | null = null;
      if (ev.replyFormat === "hf-classifier") {
        ({ value, reasoning } = scoreFromLabels(await classifyText(env, ev, rendered, opts.fetch), ev.scoreDataType));
      } else {
        const res = await caller.call({
          candidate_ref: `judge:${ev.name}`,
          model: judgeModel,
          messages:
            ev.replyFormat === "llama-guard"
              ? [{ role: "user", content: rendered }]
              : [
                  { role: "system", content: `You are an evaluator. ${OUTPUT_INSTRUCTIONS[ev.scoreDataType]}` },
                  { role: "user", content: rendered },
                ],
          temperature: 0,
        });
        if (res.finish_reason === "error") throw new Error(`judge call failed: ${res.content.slice(0, 200)}`);
        ({ value, reasoning } = ev.replyFormat === "llama-guard" ? parseLlamaGuardReply(res.content, ev.scoreDataType) : parseJudgeReply(res.content, ev.scoreDataType));
        costUsd = res.cost_usd;
        if (res.tokens_in !== undefined || res.tokens_out !== undefined) tokens = { input: res.tokens_in ?? 0, output: res.tokens_out ?? 0 };
      }
      const scoreId = await insertScore(env, cand.projectId, {
        traceId: cand.traceId,
        observationId: cand.observationId || null,
        name: ev.scoreName,
        value,
        dataType: ev.scoreDataType,
        source: "EVAL",
        comment: reasoning || null,
        author: `evaluator:${ev.name}`,
        metadata: {
          evaluatorId: ev.id, replyFormat: ev.replyFormat, judgeModel: judgeModel || null, judgeCostUsd: costUsd,
          ...(opts.judgeSource ? { judgeSource: opts.judgeSource } : {}),
          ...(tokens ? { judgeUsage: tokens } : {}),
        },
      });
      await recordJob(env, ev.id, cand, "COMPLETED", scoreId);
      summary.scored++;
    } catch (err) {
      await recordJob(env, ev.id, cand, "ERROR", undefined, err instanceof Error ? err.message : String(err));
      summary.failed++;
    }
  }
  return summary;
}

async function loadSubject(env: Env, c: Candidate): Promise<Record<string, unknown>> {
  if (!c.observationId) {
    const trace = await getTrace(env, c.projectId, c.traceId);
    if (!trace) throw new Error("trace disappeared");
    return trace;
  }
  const row = await env.DB.prepare("SELECT * FROM observations WHERE id = ? AND project_id = ?").bind(c.observationId, c.projectId).first<Row>();
  if (!row) throw new Error("observation disappeared");
  return rowToObservation(row);
}

/** A caller for hf-classifier evaluators, which call the classifier endpoint instead of a judge. */
const NO_JUDGE: LLMCaller = {
  provider: "none",
  call: () => Promise.reject(new Error("hf-classifier evaluators do not call a judge")),
};

/** The judge for an evaluator; hf-classifier evaluators need none. Throws ValidationError when no judge is configured. */
async function judgeFor(env: Env, ev: Evaluator): Promise<{ caller: LLMCaller; model?: string; judgeSource?: string }> {
  if (ev.replyFormat === "hf-classifier") return { caller: NO_JUDGE };
  const judge = await resolveJudge(env, ev);
  return { caller: judge.caller, model: judge.model, judgeSource: judge.source };
}

/** Resolve the evaluator's judge and run it (POST /v1/evaluators/:id/run). */
export async function runEvaluatorWithJudge(env: Env, ev: Evaluator, opts: { since?: string; now?: Date; fetch?: typeof fetch } = {}): Promise<RunSummary> {
  const { caller, ...judge } = await judgeFor(env, ev);
  return runEvaluator(env, ev, caller, { ...opts, ...judge });
}

/**
 * Cron entry point: run every enabled evaluator once. Each evaluator gets its
 * own judge (its LLM connection, else the instance judge); evaluators without
 * a usable judge are skipped with a log line. `caller` overrides the judge for all.
 */
export async function runOnlineEvaluators(env: Env, caller?: LLMCaller): Promise<RunSummary[]> {
  const { results } = await env.DB.prepare("SELECT * FROM evaluators WHERE enabled = 1").all<Row>();
  const out: RunSummary[] = [];
  for (const r of results) {
    const ev = rowToEvaluator(r);
    let judge: Awaited<ReturnType<typeof judgeFor>>;
    try {
      judge = caller ? { caller } : await judgeFor(env, ev);
    } catch (err) {
      console.warn(`online evaluator "${ev.name}" (${ev.id}) skipped:`, err instanceof Error ? err.message : err);
      continue;
    }
    const { caller: judgeCaller, ...rest } = judge;
    out.push(await runEvaluator(env, ev, judgeCaller, rest));
  }
  return out;
}
