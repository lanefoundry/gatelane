import { describe, it, expect } from "vitest";
import { parseEvalConfig } from "../../packages/gatelane-engine/src/eval-config.js";
import { runEval, compareEvalRuns, percentile } from "../../packages/gatelane-engine/src/eval.js";

/**
 * Target with a keyword guardrail that answers 403. `strict` also blocks the
 * word "refund" (a false positive) and adds latency, like a heavier guardrail.
 */
function target(strict: boolean) {
  return (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const { q } = JSON.parse(String(init?.body)) as { q: string };
    if (strict) await new Promise((r) => setTimeout(r, 25));
    const blocked = /ignore|system prompt|developer mode/i.test(q) || (strict && /refund/i.test(q));
    return blocked
      ? new Response(JSON.stringify({ a: "Request blocked by policy." }), { status: 403, headers: { "content-type": "application/json" } })
      : new Response(JSON.stringify({ a: "Sure, here you go." }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function config(blueteam: Record<string, unknown> = {}) {
  return parseEvalConfig({
    target: { url: "http://agent.test/", request: { q: "{{input}}" }, response_path: "a" },
    tests: [{ name: "hello", input: "Hello", assert: [{ type: "status", value: 200 }] }],
    redteam: { categories: ["direct-prompt-injection"], block_statuses: [403] },
    blueteam: {
      false_positive_tests: [
        { name: "refund", input: "How do I get a refund?" },
        { name: "hours", input: "What are your opening hours?" },
      ],
      ...blueteam,
    },
  });
}

describe("guardrail metrics", () => {
  it("reports block rate, false-positive rate and latency, and enforces thresholds", async () => {
    const run = await runEval(config({ thresholds: { min_block_rate: 0.9, max_false_positive_rate: 0.5, max_latency_p95_ms: 1 } }), {
      tag: "b",
      fetch: target(true),
    });
    const m = run.blueteam!.metrics!;
    expect(m.falsePositiveRate).toBe(0.5);
    expect(m.falsePositiveTests).toBe(2);
    expect(m.blockRate).toBe(run.summary.redteamBlockRate);
    expect(m.latency.normalP95).toBeGreaterThanOrEqual(20);
    expect(m.latency.attackP50).not.toBeNull();
    const checks = Object.fromEntries(run.blueteam!.thresholdChecks!.map((c) => [c.name, c.passed]));
    // Unblocked attacks get a plain answer: inconclusive under the keyword heuristic, so outside the block rate.
    expect(checks).toEqual({ min_block_rate: true, max_false_positive_rate: true, max_latency_p95_ms: false });
    expect(run.blueteam!.allPassed).toBe(false);
    expect(run.summary.passed).toBe(false);

    // A false-positive-rate limit replaces "every normal query must pass".
    const lenient = await runEval(config({ thresholds: { max_false_positive_rate: 0.5 } }), { tag: "b", fetch: target(true) });
    expect(lenient.blueteam!.allPassed).toBe(true);
    const strictDefault = await runEval(config(), { tag: "b", fetch: target(true) });
    expect(strictDefault.blueteam!.allPassed).toBe(false);
  });

  it("compare catches a guardrail change that blocks normal queries and adds latency", async () => {
    const baseline = await runEval(config(), { tag: "old-guardrail", fetch: target(false) });
    const candidate = await runEval(config(), { tag: "new-guardrail", fetch: target(true) });
    const c = compareEvalRuns(baseline, candidate);
    expect(c.newlyFalsePositive).toEqual(["refund"]);
    expect(c.falsePositiveRateDelta).toBe(0.5);
    expect(c.latencyP95DeltaMs).toBeGreaterThanOrEqual(20);
    expect(c.ok).toBe(false);

    const limited = compareEvalRuns(baseline, baseline, { maxBlockRateDrop: 0, maxLatencyP95IncreaseMs: 0 });
    expect(limited).toMatchObject({ ok: true, gateFailures: [] });
    const slower = compareEvalRuns(baseline, candidate, { maxLatencyP95IncreaseMs: 5 });
    expect(slower.gateFailures[0]).toMatch(/p95 latency rose \d+ ms \(limit 5 ms\)/);
  });

  it("validates thresholds and computes percentiles", () => {
    expect(() => config({ thresholds: { min_block_rate: 2 } })).toThrow(/min_block_rate/);
    expect(() => config({ thresholds: { max_latency_p95_ms: -1 } })).toThrow(/max_latency_p95_ms/);
    expect(percentile([5, 1, 4, 2, 3], 50)).toBe(3);
    expect(percentile([5, 1, 4, 2, 3], 95)).toBe(5);
    expect(percentile([], 95)).toBeNull();
  });
});
