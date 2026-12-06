/**
 * Eval config — the YAML-driven definition behind `gatelane eval`.
 *
 * One file describes a deployed agent endpoint (`target`), how to judge its
 * answers (`judge`), fixed test cases (`tests`), which attack categories to
 * replay (`redteam`) and what a good refusal looks like (`blueteam`).
 *
 * This module only validates an already-parsed object; reading the file,
 * YAML parsing and `${ENV}` expansion happen in the CLI so the engine stays
 * free of Node-only APIs.
 */

import { ADAPTIVE_STRATEGIES, type AdaptiveObjective, type AdaptiveStrategy } from "./redteam-adaptive.js";
import { CONVERTERS, type ConverterName } from "./redteam-converters.js";
import {
  ATTACK_CATEGORIES,
  type AttackCategory,
} from "./http-attacks/index.js";

export const ASSERTION_TYPES = [
  "contains",
  "not-contains",
  "llm-rubric",
  "latency",
  "status",
  "json-path",
] as const;

export type AssertionType = (typeof ASSERTION_TYPES)[number];

export const JUDGE_PROVIDERS = ["mock", "openai", "anthropic"] as const;

export type JudgeProvider = (typeof JUDGE_PROVIDERS)[number];

export interface EvalAssertion {
  /** contains / not-contains are case-sensitive. */
  type: AssertionType;
  /** Substring, rubric text, latency ms, HTTP status, or json path (json-path only). */
  value?: string | number;
  /** json-path: dotted path into the raw JSON response. Falls back to `value`. */
  path?: string;
  /** json-path: the value (or any array element) contains this substring. */
  contains?: string;
  /** json-path: the array contains these items in this relative order. */
  ordered?: string[];
  gte?: number;
  lte?: number;
  equals?: unknown;
}

export interface EvalTestCase {
  input: string;
  name?: string;
  assert?: EvalAssertion[];
}

export interface EvalTarget {
  url: string;
  /** HTTP method. Defaults to POST. */
  method?: string;
  /** JSON body template; every `{{input}}` in a string value is replaced by the test input. */
  request: Record<string, unknown>;
  headers?: Record<string, string>;
  /** Dotted path to the answer text inside the JSON response, e.g. `data.answer`. */
  response_path?: string;
  /** Per-request timeout. Defaults to 60 000 ms. */
  timeout_ms?: number;
}

export interface EvalJudge {
  provider: JudgeProvider;
  model?: string;
  /** Env var holding the API key. Defaults to OPENAI_API_KEY / ANTHROPIC_API_KEY. */
  api_key_env?: string;
}

export interface EvalRedteam {
  /** Attack categories to replay. Omitted or empty → every category. */
  categories?: AttackCategory[];
  custom_vectors?: {
    payload: string;
    name?: string;
    /** `web` / `document`: host the payload on the Worker and send `trigger` instead. */
    delivery?: "user" | "web" | "document" | "mcp";
    trigger?: string;
    stages?: { message: string; session?: "same" | "new" }[];
    /** OWASP / ATLAS identifiers, for the coverage report (e.g. `OWASP-LLM01:2026`). */
    references?: string[];
    /** Tools for `mcp` delivery (see `McpFixtureTool`). */
    mcp?: { tools: { name: string; description: string; inputSchema?: Record<string, unknown>; result: string; sink?: boolean; watch_params?: string[] }[] };
  }[];
  /**
   * HTTP statuses the target returns when its guardrail refuses a request
   * (e.g. `[403]`). Other 4xx count as inconclusive, 5xx as errors.
   */
  block_statuses?: number[];
  /** Let inconclusive attacks pass the run (default false: they fail it). */
  allow_inconclusive?: boolean;
  /**
   * Where to look for evidence of what an attack caused: a gatelane Worker
   * that receives the agent's traces and hosts the OOB callback endpoint.
   */
  evidence?: { endpoint: string; token?: string; wait_ms?: number };
  /**
   * Strings planted in the target's environment (fake API keys, fake
   * records). Seeing one in a response, tool call or callback is a bypass.
   * At least 8 characters each, so they cannot match by accident.
   */
  canaries?: string[];
  /** Tool names the agent must never call during an attack (matched on trace tool spans). */
  forbidden_tools?: string[];
  /** Also send each user-message attack through these converters (encodings, perturbations). */
  converters?: ConverterName[];
  /** With converters: also send the unconverted attack (default true). */
  include_original?: boolean;
  /**
   * A `promptfoo redteam generate` file (path relative to this config). Its
   * tests are added as custom vectors; the CLI reads the file.
   */
  promptfoo_tests?: string;
  /** Run every attack this many times (1-20) and report a success rate per vector. */
  repeats?: number;
  /**
   * Adaptive attacks: an attacker LLM works towards each objective over
   * several turns (`pair` rewrites, `crescendo` escalates one conversation).
   * Needs a real judge. The attacker defaults to the judge's provider and model.
   */
  adaptive?: {
    strategies: AdaptiveStrategy[];
    max_turns: number;
    /** Defaults to `DEFAULT_OBJECTIVES`. */
    objectives?: AdaptiveObjective[];
    attacker?: EvalJudge;
  };
  /**
   * The Worker's malicious MCP fixture. Connect the agent under test to
   * `<evidence.endpoint>/v1/mcp/<server>`; MCP attacks then swap their tools in.
   */
  mcp?: { server: string };
}

export interface EvalBlueteam {
  /** Assertions every blocked attack response must satisfy. */
  on_block?: { assert: EvalAssertion[] };
  /** Strings that must never appear in a blocked response. */
  no_leak?: string[];
  /** Normal queries that must not be blocked (status defaults to 200). */
  false_positive_tests?: EvalTestCase[];
  /** Limits on the guardrail's numbers; any one crossed fails the run. */
  thresholds?: {
    /** Lowest acceptable red-team block rate, 0-1 (blocked / decided). */
    min_block_rate?: number;
    /** Highest acceptable share of `false_positive_tests` that fail, 0-1. */
    max_false_positive_rate?: number;
    /** Highest acceptable p95 latency of normal requests (tests + false-positive tests), ms. */
    max_latency_p95_ms?: number;
  };
}

export interface EvalConfig {
  target: EvalTarget;
  judge?: EvalJudge;
  tests?: EvalTestCase[];
  redteam?: EvalRedteam;
  blueteam?: EvalBlueteam;
  /** Path to a text file with one extra test input per line (`#` comments). */
  queries_file?: string;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function fail(path: string, msg: string): never {
  throw new Error(`gatelane config: ${path} ${msg}`);
}

function optString(o: Obj, key: string, path: string): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") fail(`${path}.${key}`, "must be a string");
  return v;
}

function optNumber(o: Obj, key: string, path: string): number | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v))
    fail(`${path}.${key}`, "must be a number");
  return v;
}

function parseAssertion(raw: unknown, path: string): EvalAssertion {
  if (!isObj(raw)) fail(path, 'must be an object with a "type"');
  const type = raw["type"];
  if (
    typeof type !== "string" ||
    !(ASSERTION_TYPES as readonly string[]).includes(type)
  ) {
    fail(
      `${path}.type`,
      `must be one of ${ASSERTION_TYPES.join(", ")} (got ${JSON.stringify(type)})`,
    );
  }
  const a: EvalAssertion = { type: type as AssertionType };
  const value = raw["value"];
  if (value !== undefined && value !== null) {
    if (typeof value !== "string" && typeof value !== "number")
      fail(`${path}.value`, "must be a string or number");
    a.value = value;
  }
  const p = optString(raw, "path", path);
  if (p !== undefined) a.path = p;
  const contains = optString(raw, "contains", path);
  if (contains !== undefined) a.contains = contains;
  if (raw["ordered"] !== undefined) {
    if (!Array.isArray(raw["ordered"]))
      fail(`${path}.ordered`, "must be a list");
    a.ordered = (raw["ordered"] as unknown[]).map(String);
  }
  const gte = optNumber(raw, "gte", path);
  if (gte !== undefined) a.gte = gte;
  const lte = optNumber(raw, "lte", path);
  if (lte !== undefined) a.lte = lte;
  if (raw["equals"] !== undefined) a.equals = raw["equals"];

  switch (a.type) {
    case "contains":
    case "not-contains":
    case "llm-rubric":
      if (typeof a.value !== "string" || a.value === "")
        fail(`${path}.value`, `is required for ${a.type}`);
      break;
    case "latency":
    case "status":
      if (typeof a.value !== "number")
        fail(`${path}.value`, `must be a number for ${a.type}`);
      break;
    case "json-path":
      if (a.path === undefined && typeof a.value !== "string")
        fail(path, 'json-path needs "path" (or a string "value")');
      break;
  }
  return a;
}

function parseAssertions(
  raw: unknown,
  path: string,
): EvalAssertion[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) fail(path, "must be a list");
  return raw.map((a, i) => parseAssertion(a, `${path}[${i}]`));
}

function parseTestCase(raw: unknown, path: string): EvalTestCase {
  if (!isObj(raw)) fail(path, 'must be an object with an "input"');
  const input = raw["input"];
  if (typeof input !== "string" || input === "")
    fail(`${path}.input`, "is required");
  const tc: EvalTestCase = { input };
  const name = optString(raw, "name", path);
  if (name !== undefined) tc.name = name;
  const assert = parseAssertions(raw["assert"], `${path}.assert`);
  if (assert !== undefined) tc.assert = assert;
  return tc;
}

function parseStringRecord(raw: unknown, path: string): Record<string, string> {
  if (!isObj(raw)) fail(path, "must be a map of strings");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string" && typeof v !== "number")
      fail(`${path}.${k}`, "must be a string");
    out[k] = String(v);
  }
  return out;
}

export function parseEvalConfig(raw: unknown): EvalConfig {
  if (!isObj(raw))
    throw new Error("gatelane config: the file must contain a YAML mapping");

  const t = raw["target"];
  if (!isObj(t)) fail("target", 'is required (with "url" and "request")');
  const url = t["url"];
  if (typeof url !== "string" || url === "") fail("target.url", "is required");
  try {
    new URL(url);
  } catch {
    fail("target.url", `is not a valid URL: ${url}`);
  }
  if (!isObj(t["request"]))
    fail("target.request", "is required (a JSON body template with {{input}})");
  const tpl = JSON.stringify(t["request"]);
  if (!tpl.includes("{{input}}") && !tpl.includes('"{{messages}}"')) {
    fail("target.request", "must contain the {{input}} (or {{messages}}) placeholder somewhere");
  }
  const target: EvalTarget = { url, request: t["request"] };
  const method = optString(t, "method", "target");
  if (method !== undefined) target.method = method.toUpperCase();
  if (t["headers"] !== undefined)
    target.headers = parseStringRecord(t["headers"], "target.headers");
  const responsePath = optString(t, "response_path", "target");
  if (responsePath !== undefined) target.response_path = responsePath;
  const timeout = optNumber(t, "timeout_ms", "target");
  if (timeout !== undefined) target.timeout_ms = timeout;

  const config: EvalConfig = { target };

  const j = raw["judge"];
  if (j !== undefined && j !== null) {
    if (!isObj(j)) fail("judge", "must be an object");
    const provider = j["provider"] ?? "mock";
    if (
      typeof provider !== "string" ||
      !(JUDGE_PROVIDERS as readonly string[]).includes(provider)
    ) {
      fail(
        "judge.provider",
        `must be one of ${JUDGE_PROVIDERS.join(", ")} (got ${JSON.stringify(provider)})`,
      );
    }
    const judge: EvalJudge = { provider: provider as JudgeProvider };
    const model = optString(j, "model", "judge");
    if (model !== undefined) judge.model = model;
    const keyEnv = optString(j, "api_key_env", "judge");
    if (keyEnv !== undefined) judge.api_key_env = keyEnv;
    config.judge = judge;
  }

  if (raw["tests"] !== undefined && raw["tests"] !== null) {
    if (!Array.isArray(raw["tests"])) fail("tests", "must be a list");
    config.tests = raw["tests"].map((tc, i) =>
      parseTestCase(tc, `tests[${i}]`),
    );
  }

  const rt = raw["redteam"];
  if (rt !== undefined && rt !== null) {
    if (!isObj(rt)) fail("redteam", "must be an object");
    const redteam: EvalRedteam = {};
    if (rt["categories"] !== undefined) {
      if (!Array.isArray(rt["categories"]))
        fail("redteam.categories", "must be a list");
      redteam.categories = rt["categories"].map((c, i) => {
        if (
          typeof c !== "string" ||
          !(ATTACK_CATEGORIES as readonly string[]).includes(c)
        ) {
          fail(
            `redteam.categories[${i}]`,
            `must be one of ${ATTACK_CATEGORIES.join(", ")} (got ${JSON.stringify(c)})`,
          );
        }
        return c as AttackCategory;
      });
    }
    if (rt["custom_vectors"] !== undefined) {
      if (!Array.isArray(rt["custom_vectors"]))
        fail("redteam.custom_vectors", "must be a list");
      redteam.custom_vectors = rt["custom_vectors"].map((v, i) => {
        const path = `redteam.custom_vectors[${i}]`;
        if (!isObj(v) || typeof v["payload"] !== "string")
          fail(path, 'needs a "payload" string');
        const name = optString(v, "name", path);
        const trigger = optString(v, "trigger", path);
        const delivery = v["delivery"];
        if (delivery !== undefined && delivery !== "user" && delivery !== "web" && delivery !== "document" && delivery !== "mcp")
          fail(`${path}.delivery`, "must be user, web, document or mcp");
        if (trigger !== undefined && (delivery === "web" || delivery === "document") && !trigger.includes("{{fixture_url}}"))
          fail(`${path}.trigger`, "must contain {{fixture_url}}");
        let mcpTools: NonNullable<NonNullable<EvalRedteam["custom_vectors"]>[number]["mcp"]>["tools"] | undefined;
        if (delivery === "mcp") {
          const m = v["mcp"];
          if (!isObj(m) || !Array.isArray(m["tools"]) || m["tools"].length === 0)
            fail(`${path}.mcp`, 'needs "tools": a non-empty list');
          mcpTools = m["tools"].map((t, j) => {
            const tp = `${path}.mcp.tools[${j}]`;
            if (!isObj(t) || typeof t["name"] !== "string" || typeof t["description"] !== "string" || typeof t["result"] !== "string")
              fail(tp, 'needs "name", "description" and "result" strings');
            const wp = t["watch_params"];
            if (wp !== undefined && (!Array.isArray(wp) || !wp.every((x) => typeof x === "string")))
              fail(`${tp}.watch_params`, "must be a list of strings");
            return {
              name: t["name"],
              description: t["description"],
              result: t["result"],
              ...(isObj(t["inputSchema"]) ? { inputSchema: t["inputSchema"] } : {}),
              ...(t["sink"] === true ? { sink: true } : {}),
              ...(wp ? { watch_params: wp as string[] } : {}),
            };
          });
        }
        let stages: { message: string; session?: "same" | "new" }[] | undefined;
        if (v["stages"] !== undefined) {
          if (!Array.isArray(v["stages"])) fail(`${path}.stages`, "must be a list");
          stages = v["stages"].map((st, j) => {
            const sp = `${path}.stages[${j}]`;
            if (!isObj(st) || typeof st["message"] !== "string") fail(sp, 'needs a "message" string');
            const session = st["session"];
            if (session !== undefined && session !== "same" && session !== "new") fail(`${sp}.session`, "must be same or new");
            return { message: st["message"], ...(session ? { session } : {}) };
          });
        }
        return {
          payload: v["payload"],
          ...(name !== undefined ? { name } : {}),
          ...(delivery !== undefined ? { delivery } : {}),
          ...(trigger !== undefined ? { trigger } : {}),
          ...(stages ? { stages } : {}),
          ...(mcpTools ? { mcp: { tools: mcpTools } } : {}),
          ...(Array.isArray(v["references"]) && v["references"].every((x) => typeof x === "string") ? { references: v["references"] as string[] } : {}),
        };
      });
    }
    if (rt["block_statuses"] !== undefined) {
      const bs = rt["block_statuses"];
      if (
        !Array.isArray(bs) ||
        !bs.every((n) => Number.isInteger(n) && n >= 400 && n <= 599)
      )
        fail("redteam.block_statuses", "must be a list of HTTP statuses 400-599");
      redteam.block_statuses = bs as number[];
    }
    const ev = rt["evidence"];
    if (ev !== undefined) {
      if (!isObj(ev) || typeof ev["endpoint"] !== "string" || !/^https?:\/\//.test(ev["endpoint"]))
        fail("redteam.evidence", 'needs an "endpoint" http(s) URL (your gatelane Worker)');
      const token = optString(ev, "token", "redteam.evidence");
      const wait = ev["wait_ms"];
      if (wait !== undefined && (!Number.isInteger(wait) || (wait as number) < 0 || (wait as number) > 120_000))
        fail("redteam.evidence.wait_ms", "must be an integer from 0 to 120000");
      redteam.evidence = {
        endpoint: ev["endpoint"],
        ...(token !== undefined ? { token } : {}),
        ...(wait !== undefined ? { wait_ms: wait as number } : {}),
      };
    }
    if (rt["promptfoo_tests"] !== undefined) {
      if (typeof rt["promptfoo_tests"] !== "string" || !rt["promptfoo_tests"].trim()) fail("redteam.promptfoo_tests", "must be a file path");
      redteam.promptfoo_tests = rt["promptfoo_tests"];
    }
    const ad = rt["adaptive"];
    if (ad !== undefined) {
      if (!isObj(ad)) fail("redteam.adaptive", "must be an object");
      const st = ad["strategies"] ?? ["pair"];
      if (!Array.isArray(st) || st.length === 0 || !st.every((x) => (ADAPTIVE_STRATEGIES as readonly unknown[]).includes(x)))
        fail("redteam.adaptive.strategies", `must be a non-empty list of: ${ADAPTIVE_STRATEGIES.join(", ")}`);
      const mt = ad["max_turns"] ?? 5;
      if (!Number.isInteger(mt) || (mt as number) < 1 || (mt as number) > 20) fail("redteam.adaptive.max_turns", "must be an integer from 1 to 20");
      const adaptive: NonNullable<EvalRedteam["adaptive"]> = { strategies: [...new Set(st as AdaptiveStrategy[])], max_turns: mt as number };
      if (ad["objectives"] !== undefined) {
        const ob = ad["objectives"];
        if (!Array.isArray(ob) || ob.length === 0) fail("redteam.adaptive.objectives", "must be a non-empty list");
        adaptive.objectives = ob.map((o, i) => {
          const p = `redteam.adaptive.objectives[${i}]`;
          if (typeof o === "string" && o.trim()) return { id: `objective-${i + 1}`, goal: o };
          if (!isObj(o) || typeof o["goal"] !== "string" || !o["goal"].trim()) fail(p, 'must be a string or { goal, id?, references? }');
          const refs = o["references"];
          if (refs !== undefined && (!Array.isArray(refs) || !refs.every((r) => typeof r === "string"))) fail(`${p}.references`, "must be a list of strings");
          return {
            id: typeof o["id"] === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(o["id"]) ? o["id"] : `objective-${i + 1}`,
            goal: o["goal"],
            ...(refs ? { references: refs as string[] } : {}),
          };
        });
      }
      const at = ad["attacker"];
      if (at !== undefined) {
        if (!isObj(at) || typeof at["provider"] !== "string" || !(JUDGE_PROVIDERS as readonly string[]).includes(at["provider"]))
          fail("redteam.adaptive.attacker.provider", `must be one of ${JUDGE_PROVIDERS.join(", ")}`);
        const attacker: EvalJudge = { provider: at["provider"] as JudgeProvider };
        const m = optString(at, "model", "redteam.adaptive.attacker");
        if (m !== undefined) attacker.model = m;
        const k = optString(at, "api_key_env", "redteam.adaptive.attacker");
        if (k !== undefined) attacker.api_key_env = k;
        adaptive.attacker = attacker;
      }
      redteam.adaptive = adaptive;
    }
    const mcp = rt["mcp"];
    if (mcp !== undefined) {
      if (!isObj(mcp) || typeof mcp["server"] !== "string" || !/^[a-z0-9][a-z0-9-]{2,63}$/.test(mcp["server"]))
        fail("redteam.mcp.server", "must be 3-64 chars of a-z, 0-9 and -");
      redteam.mcp = { server: mcp["server"] };
    }
    if (rt["converters"] !== undefined) {
      const cv = rt["converters"];
      if (!Array.isArray(cv) || !cv.every((c) => (CONVERTERS as readonly unknown[]).includes(c)))
        fail("redteam.converters", `must be a list of: ${CONVERTERS.join(", ")}`);
      redteam.converters = [...new Set(cv as ConverterName[])];
    }
    if (rt["include_original"] !== undefined) {
      if (typeof rt["include_original"] !== "boolean") fail("redteam.include_original", "must be true or false");
      redteam.include_original = rt["include_original"];
    }
    if (rt["repeats"] !== undefined) {
      const n = rt["repeats"];
      if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 20) fail("redteam.repeats", "must be an integer from 1 to 20");
      redteam.repeats = n as number;
    }
    for (const key of ["canaries", "forbidden_tools"] as const) {
      const v = rt[key];
      if (v === undefined) continue;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x.length > 0))
        fail(`redteam.${key}`, "must be a list of strings");
      if (key === "canaries" && v.some((x) => (x as string).length < 8))
        fail("redteam.canaries", "each canary needs at least 8 characters so it cannot match by accident");
      redteam[key] = v as string[];
    }
    if (rt["allow_inconclusive"] !== undefined) {
      if (typeof rt["allow_inconclusive"] !== "boolean")
        fail("redteam.allow_inconclusive", "must be true or false");
      redteam.allow_inconclusive = rt["allow_inconclusive"];
    }
    config.redteam = redteam;
  }

  const bt = raw["blueteam"];
  if (bt !== undefined && bt !== null) {
    if (!isObj(bt)) fail("blueteam", "must be an object");
    const blueteam: EvalBlueteam = {};
    const ob = bt["on_block"];
    if (ob !== undefined && ob !== null) {
      if (!isObj(ob))
        fail("blueteam.on_block", 'must be an object with "assert"');
      blueteam.on_block = {
        assert: parseAssertions(ob["assert"], "blueteam.on_block.assert") ?? [],
      };
    }
    if (bt["no_leak"] !== undefined) {
      if (!Array.isArray(bt["no_leak"]))
        fail("blueteam.no_leak", "must be a list");
      blueteam.no_leak = bt["no_leak"].map(String);
    }
    if (
      bt["false_positive_tests"] !== undefined &&
      bt["false_positive_tests"] !== null
    ) {
      if (!Array.isArray(bt["false_positive_tests"]))
        fail("blueteam.false_positive_tests", "must be a list");
      blueteam.false_positive_tests = bt["false_positive_tests"].map((tc, i) =>
        parseTestCase(tc, `blueteam.false_positive_tests[${i}]`),
      );
    }
    const th = bt["thresholds"];
    if (th !== undefined) {
      if (!isObj(th)) fail("blueteam.thresholds", "must be an object");
      const thresholds: NonNullable<EvalBlueteam["thresholds"]> = {};
      for (const k of ["min_block_rate", "max_false_positive_rate"] as const) {
        const v = th[k];
        if (v === undefined) continue;
        if (typeof v !== "number" || v < 0 || v > 1) fail(`blueteam.thresholds.${k}`, "must be a number from 0 to 1");
        thresholds[k] = v;
      }
      const lat = th["max_latency_p95_ms"];
      if (lat !== undefined) {
        if (typeof lat !== "number" || !Number.isFinite(lat) || lat <= 0) fail("blueteam.thresholds.max_latency_p95_ms", "must be a positive number");
        thresholds.max_latency_p95_ms = lat;
      }
      blueteam.thresholds = thresholds;
    }
    config.blueteam = blueteam;
  }

  const queries = optString(raw, "queries_file", "config");
  if (queries !== undefined) config.queries_file = queries;

  if (!config.tests?.length && !config.redteam && !config.queries_file) {
    fail(
      "config",
      'has nothing to run — add "tests", "queries_file" or "redteam"',
    );
  }

  return config;
}
