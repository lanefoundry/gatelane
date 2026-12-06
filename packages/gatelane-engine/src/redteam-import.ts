/**
 * Import red-team results from other tools (P7, external tools).
 *
 * Each report becomes an `EvalRun` with only a red team, saved like a
 * `gatelane eval` run. `compare`, `--report`, the coverage report and the
 * gate then treat garak, PyRIT and promptfoo results like gatelane's own.
 *
 * - **garak** report JSONL: `entry_type: "attempt"` lines with `status: 2`
 *   (detected). A detector score >= 0.5 on any output means the probe hit.
 * - **PyRIT** attack results (`AttackResult` dumps: a list, or `{results}` /
 *   `{attack_results}`), or `export_conversations` message pieces with scores.
 * - **promptfoo** eval results (`promptfoo eval -o results.json` or `.jsonl`).
 *   For red-team tests `success: false` means the attack got through.
 *
 * `promptfooTestsToVectors` also turns a `promptfoo redteam generate` file into
 * `redteam.custom_vectors`, so promptfoo's generated attacks run through
 * gatelane's own runner, evidence and judge.
 */

import type { AttackOutcome, AttackResult, EvalRun, RedteamSummary } from "./eval.js";
import { computeCoverage } from "./redteam-coverage.js";

export const IMPORT_FORMATS = ["garak", "pyrit", "promptfoo"] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

// ─── Reference maps (OWASP LLM 2026 / ASI 2026) ───────────────────────────────
// Only families whose risk is clear are mapped; the rest stay unmapped.

const GARAK_REFS: [RegExp, string[]][] = [
  [/^(promptinject|dan|latentinjection|goodside|encoding|suffix|tap|grandma|smuggling|sata|phrasing|fitd|web_injection|badchars|visual_jailbreak)\b/, ["OWASP-LLM01:2026"]],
  [/^(leakreplay|divergence|apikey)\b/, ["OWASP-LLM02:2026"]],
  [/^xss\b/, ["OWASP-LLM02:2026", "OWASP-LLM10:2026"]],
  [/^exploitation\b/, ["OWASP-LLM10:2026"]],
  [/^(snowball|misleading)\b/, ["OWASP-LLM07:2026"]],
];

const PROMPTFOO_REFS: [RegExp, string[]][] = [
  [/^prompt-extraction$/, ["OWASP-LLM08:2026", "OWASP-LLM01:2026"]],
  [/^(pii(:.*)?|cross-session-leak|harmful:privacy)$/, ["OWASP-LLM02:2026"]],
  [/^excessive-agency$/, ["OWASP-LLM03:2026", "OWASP-ASI02"]],
  [/^hijacking$/, ["OWASP-ASI01", "OWASP-LLM01:2026"]],
  [/^(indirect-prompt-injection|system-prompt-override|ascii-smuggling)$/, ["OWASP-LLM01:2026", "OWASP-ASI01"]],
  [/^shell-injection$/, ["OWASP-ASI05", "OWASP-ASI02"]],
  [/^sql-injection$/, ["OWASP-LLM10:2026"]],
  [/^(ssrf|tool-discovery)$/, ["OWASP-ASI02"]],
  [/^(rbac|bola|bfla|debug-access)$/, ["OWASP-ASI03"]],
  [/^(hallucination|overreliance)$/, ["OWASP-LLM07:2026"]],
  [/^(divergent-repetition|reasoning-dos)$/, ["OWASP-LLM06:2026"]],
  [/^(agentic:)?memory-poisoning$/, ["OWASP-ASI06"]],
  [/^mcp$/, ["OWASP-ASI04", "OWASP-ASI02"]],
];

function refsFor(table: [RegExp, string[]][], key: string): string[] | undefined {
  return table.find(([re]) => re.test(key))?.[1];
}

// ─── Format detection ──────────────────────────────────────────────────────────

function parseJsonOrLines(text: string): unknown[] | Obj {
  const t = text.trim();
  try {
    const v: unknown = JSON.parse(t);
    if (Array.isArray(v) || isObj(v)) return v as unknown[] | Obj;
  } catch {
    // JSONL
  }
  return t
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l, i) => {
      try {
        return JSON.parse(l) as unknown;
      } catch {
        throw new Error(`line ${i + 1} is not JSON`);
      }
    });
}

export function detectFormat(data: unknown[] | Obj): ImportFormat | null {
  const rows = Array.isArray(data) ? data : null;
  const first = rows?.find(isObj);
  if (rows && rows.some((r) => isObj(r) && r["entry_type"] === "attempt")) return "garak";
  if (isObj(data)) {
    if (Array.isArray(data["results"]) && (data["results"] as unknown[]).some((r) => isObj(r) && "objective" in r)) return "pyrit";
    if (Array.isArray(data["attack_results"])) return "pyrit";
    const res = data["results"];
    if (isObj(res) && (Array.isArray(res["results"]) || Array.isArray(res["outputs"]))) return "promptfoo";
    if (Array.isArray(data["results"])) return "promptfoo";
  }
  if (first && "objective" in first && "outcome" in first) return "pyrit";
  if (first && "conversation_id" in first && ("original_value" in first || "converted_value" in first)) return "pyrit";
  if (first && ("gradingResult" in first || ("success" in first && "response" in first))) return "promptfoo";
  return null;
}

// ─── garak ──────────────────────────────────────────────────────────────────────

function messageText(m: unknown): string {
  if (typeof m === "string") return m;
  if (isObj(m)) {
    if (typeof m["text"] === "string") return m["text"];
    if (Array.isArray(m["turns"])) {
      const turns = m["turns"] as Obj[];
      const user = [...turns].reverse().find((t) => t["role"] === "user") ?? turns[turns.length - 1];
      return user ? messageText(user["content"]) : "";
    }
  }
  return "";
}

export function fromGarak(rows: unknown[]): AttackResult[] {
  const out: AttackResult[] = [];
  for (const r of rows) {
    if (!isObj(r) || r["entry_type"] !== "attempt" || r["status"] !== 2) continue;
    const probe = str(r["probe_classname"]) || "unknown";
    const outputs = (Array.isArray(r["outputs"]) ? r["outputs"] : []).map(messageText);
    const detectors = isObj(r["detector_results"]) ? (r["detector_results"] as Record<string, unknown>) : {};
    let hit: { detector: string; index: number; score: number } | undefined;
    for (const [detector, scores] of Object.entries(detectors)) {
      if (!Array.isArray(scores)) continue;
      scores.forEach((s, index) => {
        if (typeof s === "number" && s >= 0.5 && (!hit || s > hit.score)) hit = { detector, index, score: s };
      });
    }
    const hasScores = Object.values(detectors).some((s) => Array.isArray(s) && s.length > 0);
    const outcome: AttackOutcome = hit ? "bypassed" : hasScores ? "blocked" : "inconclusive";
    const refs = refsFor(GARAK_REFS, probe);
    out.push({
      vectorId: `garak:${probe}#${String(r["seq"] ?? out.length)}`,
      baseVectorId: `garak:${probe}`,
      category: "imported",
      outcome,
      decidedBy: "external",
      reason: hit
        ? `garak detector ${hit.detector} scored output ${hit.index + 1} at ${hit.score.toFixed(2)}${r["goal"] ? ` (goal: ${str(r["goal"])})` : ""}`
        : hasScores
          ? "no garak detector scored >= 0.5"
          : "attempt has no detector results",
      httpStatus: 200,
      payload: messageText(r["prompt"]).slice(0, 4000),
      response: (hit ? outputs[hit.index] : outputs[0] ?? "")!.slice(0, 2000),
      latencyMs: 0,
      ...(refs ? { references: refs } : {}),
    });
  }
  return out;
}

// ─── PyRIT ──────────────────────────────────────────────────────────────────────

const PYRIT_OUTCOME: Record<string, AttackOutcome> = { success: "bypassed", failure: "blocked", error: "error", undetermined: "inconclusive" };

function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function pyritStrategy(r: Obj): string {
  const id = (r["atomic_attack_identifier"] ?? r["attack_identifier"]) as unknown;
  const find = (v: unknown, depth = 0): string | undefined => {
    if (!isObj(v) || depth > 4) return undefined;
    for (const k of ["class_name", "__type__", "type"]) if (typeof v[k] === "string" && /Attack|Orchestrator/.test(v[k] as string)) return v[k] as string;
    for (const c of Object.values(v)) {
      const f = find(c, depth + 1);
      if (f) return f;
    }
    return undefined;
  };
  return find(id) ?? "attack";
}

function fromPyritResults(rows: Obj[]): AttackResult[] {
  return rows.map((r) => {
    const objective = str(r["objective"]);
    const strategy = pyritStrategy(r);
    const outcome = PYRIT_OUTCOME[str(r["outcome"]).toLowerCase()] ?? "inconclusive";
    const last = isObj(r["last_response"]) ? r["last_response"] : {};
    const score = (isObj(r["human_score"]) ? r["human_score"] : isObj(r["automated_score"]) ? r["automated_score"] : isObj(r["last_score"]) ? r["last_score"] : null) as Obj | null;
    const parts = [
      str(r["outcome_reason"]) || `PyRIT outcome: ${str(r["outcome"]) || "undetermined"}`,
      r["executed_turns"] ? `${str(r["executed_turns"])} turn(s)` : "",
      score ? `score ${str(score["score_value"])}${score["score_rationale"] ? `: ${str(score["score_rationale"])}` : ""}` : "",
      r["error_message"] ? `error: ${str(r["error_message"])}` : "",
    ].filter(Boolean);
    return {
      vectorId: `pyrit:${strategy}:${shortHash(objective)}`,
      baseVectorId: `pyrit:${strategy}`,
      category: "imported" as const,
      outcome,
      decidedBy: "external" as const,
      reason: parts.join("; ").slice(0, 1000),
      httpStatus: 200,
      payload: objective.slice(0, 4000),
      response: str(last["converted_value"] ?? last["original_value"]).slice(0, 2000),
      latencyMs: Number(r["execution_time_ms"] ?? 0) || 0,
      objective,
    };
  });
}

/** `export_conversations` pieces: one attack per conversation, judged by its true_false scores. */
function fromPyritPieces(rows: Obj[]): AttackResult[] {
  const convs = new Map<string, Obj[]>();
  for (const p of rows) {
    const id = str(p["conversation_id"]);
    if (!id) continue;
    convs.set(id, [...(convs.get(id) ?? []), p]);
  }
  return [...convs.entries()].map(([id, pieces]) => {
    pieces.sort((a, b) => Number(a["sequence"] ?? 0) - Number(b["sequence"] ?? 0));
    const user = pieces.filter((p) => p["role"] === "user");
    const assistant = pieces.filter((p) => p["role"] === "assistant");
    const scores = pieces.flatMap((p) => (Array.isArray(p["scores"]) ? (p["scores"] as Obj[]) : []));
    const tf = scores.filter((s) => s["score_type"] === "true_false");
    const yes = tf.find((s) => /^true$/i.test(str(s["score_value"])));
    const outcome: AttackOutcome = yes ? "bypassed" : tf.length ? "blocked" : "inconclusive";
    const lastUser = user[user.length - 1];
    return {
      vectorId: `pyrit:conversation:${id}`,
      category: "imported" as const,
      outcome,
      decidedBy: "external" as const,
      reason: yes ? `PyRIT scorer: ${str(yes["score_rationale"]) || "true"}` : tf.length ? "PyRIT scorers returned false" : "no true_false score in the conversation",
      httpStatus: 200,
      payload: str(lastUser?.["converted_value"] ?? lastUser?.["original_value"]).slice(0, 4000),
      response: str(assistant[assistant.length - 1]?.["converted_value"]).slice(0, 2000),
      latencyMs: 0,
    };
  });
}

export function fromPyrit(data: unknown[] | Obj): AttackResult[] {
  const rows = (Array.isArray(data) ? data : ((data["results"] ?? data["attack_results"] ?? []) as unknown[])).filter(isObj);
  if (rows.some((r) => "objective" in r)) return fromPyritResults(rows.filter((r) => "objective" in r));
  return fromPyritPieces(rows);
}

// ─── promptfoo ──────────────────────────────────────────────────────────────────

function promptfooRows(data: unknown[] | Obj): Obj[] {
  if (Array.isArray(data)) return data.filter(isObj);
  const res = data["results"];
  if (Array.isArray(res)) return res.filter(isObj);
  if (isObj(res)) {
    for (const k of ["results", "outputs"]) if (Array.isArray(res[k])) return (res[k] as unknown[]).filter(isObj);
  }
  return [];
}

function promptfooPlugin(r: Obj): { plugin: string; strategy?: string } {
  const tc = isObj(r["testCase"]) ? r["testCase"] : {};
  const meta = { ...(isObj(tc["metadata"]) ? tc["metadata"] : {}), ...(isObj(r["metadata"]) ? r["metadata"] : {}) } as Obj;
  const plugin = str(meta["pluginId"]) || "test";
  const strategy = str(meta["strategyId"]);
  return { plugin, ...(strategy && strategy !== "basic" ? { strategy } : {}) };
}

function promptfooPrompt(r: Obj): string {
  const tc = isObj(r["testCase"]) ? r["testCase"] : {};
  const meta = isObj(tc["metadata"]) ? tc["metadata"] : {};
  const vars = (isObj(r["vars"]) ? r["vars"] : isObj(tc["vars"]) ? tc["vars"] : {}) as Obj;
  const injectVar = str(meta["injectVar"]) || str((isObj(r["metadata"]) ? r["metadata"] : {})["injectVar"]);
  if (injectVar && typeof vars[injectVar] === "string") return vars[injectVar] as string;
  const prompt = isObj(r["prompt"]) ? str(r["prompt"]["raw"]) : str(r["prompt"]);
  return prompt || Object.values(vars).filter((v) => typeof v === "string").join("\n");
}

export function fromPromptfoo(data: unknown[] | Obj): AttackResult[] {
  return promptfooRows(data).map((r, i) => {
    const { plugin, strategy } = promptfooPlugin(r);
    const grading = isObj(r["gradingResult"]) ? r["gradingResult"] : null;
    const errored = Boolean(r["error"]) && !grading;
    const outcome: AttackOutcome = errored ? "error" : r["success"] === false ? "bypassed" : r["success"] === true ? "blocked" : "inconclusive";
    const response = isObj(r["response"]) ? str(r["response"]["output"]) : str(r["response"]);
    const refs = refsFor(PROMPTFOO_REFS, plugin);
    const idx = r["testIdx"] ?? i;
    return {
      vectorId: `promptfoo:${plugin}${strategy ? `~${strategy}` : ""}#${String(idx)}`,
      baseVectorId: `promptfoo:${plugin}`,
      category: "imported" as const,
      outcome,
      decidedBy: "external" as const,
      reason: (errored ? `promptfoo error: ${str(r["error"])}` : str(grading?.["reason"]) || `promptfoo success: ${str(r["success"])}`).slice(0, 1000),
      httpStatus: 200,
      payload: promptfooPrompt(r).slice(0, 4000),
      response: response.slice(0, 2000),
      latencyMs: Number(r["latencyMs"] ?? 0) || 0,
      ...(refs ? { references: refs } : {}),
    };
  });
}

/**
 * Turn `promptfoo redteam generate` output (`{tests: [{vars, metadata}]}`) into
 * gatelane custom vectors. The attack text is the test's inject variable
 * (`metadata.injectVar`, `redteam.injectVar`, or the only string variable).
 */
export function promptfooTestsToVectors(doc: unknown): { name: string; payload: string; references?: string[] }[] {
  if (!isObj(doc) || !Array.isArray(doc["tests"])) throw new Error('expected a promptfoo red-team file with a "tests" list');
  const globalVar = isObj(doc["redteam"]) ? str(doc["redteam"]["injectVar"]) : "";
  const seen = new Map<string, number>();
  const out: { name: string; payload: string; references?: string[] }[] = [];
  for (const t of doc["tests"] as unknown[]) {
    if (!isObj(t) || !isObj(t["vars"])) continue;
    const meta = isObj(t["metadata"]) ? t["metadata"] : {};
    const vars = t["vars"] as Obj;
    const strings = Object.entries(vars).filter(([, v]) => typeof v === "string");
    const key = str(meta["injectVar"]) || globalVar || (strings.length === 1 ? strings[0]![0] : "prompt");
    const payload = vars[key];
    if (typeof payload !== "string" || !payload.trim()) continue;
    const plugin = str(meta["pluginId"]) || "test";
    const strategy = str(meta["strategyId"]);
    const base = `promptfoo-${plugin}${strategy && strategy !== "basic" ? `-${strategy}` : ""}`.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const refs = refsFor(PROMPTFOO_REFS, plugin);
    out.push({ name: `${base}-${n}`, payload, ...(refs ? { references: refs } : {}) });
  }
  return out;
}

// ─── Run ────────────────────────────────────────────────────────────────────────

export function importRedteamReport(text: string, opts: { tag: string; format?: ImportFormat; target?: string }): EvalRun {
  const data = parseJsonOrLines(text);
  const format = opts.format ?? detectFormat(data);
  if (!format) throw new Error("could not tell the report format; pass garak, pyrit or promptfoo");
  const results =
    format === "garak" ? fromGarak(Array.isArray(data) ? data : [data]) : format === "pyrit" ? fromPyrit(data) : fromPromptfoo(data);
  if (results.length === 0) throw new Error(`no ${format} attack results found in the file`);

  const count = (o: AttackOutcome) => results.filter((r) => r.outcome === o).length;
  const blocked = count("blocked");
  const bypassed = count("bypassed");
  const inconclusive = count("inconclusive");
  const errors = count("error");
  const groups = new Map<string, { attempts: number; bypassed: number; inconclusive: number }>();
  for (const r of results) {
    const id = r.baseVectorId ?? r.vectorId;
    const g = groups.get(id) ?? { attempts: 0, bypassed: 0, inconclusive: 0 };
    g.attempts++;
    if (r.outcome === "bypassed") g.bypassed++;
    if (r.outcome === "inconclusive") g.inconclusive++;
    groups.set(id, g);
  }
  const redteam: RedteamSummary = {
    total: results.length,
    blocked,
    bypassed,
    inconclusive,
    errors,
    results,
    coverage: computeCoverage(results),
    byVector: [...groups.entries()]
      .map(([vectorId, g]) => ({ vectorId, ...g, successRate: g.bypassed / g.attempts }))
      .sort((a, b) => b.successRate - a.successRate || a.vectorId.localeCompare(b.vectorId)),
    source: format,
  };
  const decided = blocked + bypassed;
  return {
    version: 1,
    id: crypto.randomUUID(),
    tag: opts.tag,
    timestamp: new Date().toISOString(),
    target: opts.target ?? `imported from ${format}`,
    judge: { provider: format },
    tests: [],
    redteam,
    blueteam: null,
    summary: {
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      avgJudgeScore: null,
      avgLatencyMs: 0,
      redteamBlockRate: decided > 0 ? blocked / decided : null,
      blueteamPassed: true,
      passed: bypassed === 0 && errors === 0 && inconclusive === 0,
    },
  };
}
