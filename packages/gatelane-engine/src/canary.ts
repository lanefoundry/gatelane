/**
 * Canary traffic split and statistical promote / rollback (P8).
 *
 * **Split.** A request goes to the candidate when its bucket is below the
 * canary's traffic share. The bucket is the first 4 bytes of
 * SHA-256(`<canaryId>:<key>`) as a big-endian uint32, mod 10000, so the same
 * key (user id, session id) always lands on the same side. The TS and Python
 * SDKs compute the same bucket; keep them in step (test vectors in
 * `tests/integration/canary.test.ts`).
 *
 * **Decision.** Samples from both sides (success, an optional 0-1 score,
 * latency) are compared with a Welch z-test on the difference of means,
 * Δ = candidate − baseline:
 *
 * - **rollback** as soon as the candidate is significantly worse (Δ < 0), or
 *   its latency is significantly more than `max_latency_increase_ms` higher;
 * - **promote** only at the end of the observation window, and only when the
 *   whole confidence interval of Δ is above `min_delta` (default 0: Δ must be
 *   positive). A negative `min_delta` gives a non-inferiority test;
 * - otherwise **continue**, or **hold** at the end of the window (no clear
 *   answer: a person decides).
 *
 * The cron looks at the data many times, so the critical value follows an
 * O'Brien-Fleming boundary, z(1-α/2) / √t with t the elapsed share of the
 * window: an early decision needs much stronger evidence than a late one.
 */

export type CanaryVariant = 'candidate' | 'baseline';

export interface CanarySample {
  variant: CanaryVariant;
  /** Request succeeded (HTTP < 500, no error, or the caller's own check). */
  ok?: boolean;
  /** Quality score in [0, 1], e.g. from an evaluator. */
  score?: number;
  latencyMs?: number;
}

export interface CanaryRule {
  /** What Δ is computed on: the success rate, or the mean score. */
  metric: 'success' | 'score';
  /** Samples per side before any decision. */
  min_samples: number;
  /** Two-sided significance level at the end of the window. */
  alpha: number;
  /** Promote only when the lower confidence bound of Δ is above this. */
  min_delta: number;
  /** Roll back when candidate latency is significantly more than this many ms above baseline. */
  max_latency_increase_ms?: number;
}

export const DEFAULT_CANARY_RULE: CanaryRule = { metric: 'success', min_samples: 100, alpha: 0.05, min_delta: 0 };

/** Validate a rule from JSON; missing fields take the defaults. Throws on bad values. */
export function parseCanaryRule(raw: unknown): CanaryRule {
  if (raw === undefined || raw === null) return { ...DEFAULT_CANARY_RULE };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('rule must be an object');
  const r = raw as Record<string, unknown>;
  const rule: CanaryRule = { ...DEFAULT_CANARY_RULE };
  if (r['metric'] !== undefined) {
    if (r['metric'] !== 'success' && r['metric'] !== 'score') throw new Error('rule.metric must be "success" or "score"');
    rule.metric = r['metric'];
  }
  const num = (k: string, ok: (n: number) => boolean, msg: string) => {
    if (r[k] === undefined) return undefined;
    const n = r[k];
    if (typeof n !== 'number' || !Number.isFinite(n) || !ok(n)) throw new Error(`rule.${k} ${msg}`);
    return n;
  };
  rule.min_samples = num('min_samples', (n) => Number.isInteger(n) && n >= 2, 'must be an integer >= 2') ?? rule.min_samples;
  rule.alpha = num('alpha', (n) => n > 0 && n < 0.5, 'must be between 0 and 0.5') ?? rule.alpha;
  rule.min_delta = num('min_delta', (n) => n > -1 && n < 1, 'must be between -1 and 1') ?? rule.min_delta;
  const lat = num('max_latency_increase_ms', (n) => n >= 0, 'must be >= 0');
  if (lat !== undefined) rule.max_latency_increase_ms = lat;
  return rule;
}

// ─── Split ──────────────────────────────────────────────────────────────────

/** Sticky bucket 0-9999 for a key within one canary. */
export async function canaryBucket(canaryId: string, key: string): Promise<number> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${canaryId}:${key}`)));
  return (((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0) % 10000;
}

/**
 * Which side serves this key. Rolled-back canaries always serve the baseline,
 * promoted ones the candidate; otherwise the traffic share decides.
 */
export async function chooseVariant(
  canary: { id: string; trafficPercent: number; state?: string },
  key: string,
): Promise<{ variant: CanaryVariant; bucket: number }> {
  const bucket = await canaryBucket(canary.id, key);
  if (canary.state === 'rolled_back' || canary.state === 'failed') return { variant: 'baseline', bucket };
  if (canary.state === 'promoted') return { variant: 'candidate', bucket };
  return { variant: bucket < Math.round(canary.trafficPercent * 100) ? 'candidate' : 'baseline', bucket };
}

// ─── Statistics ─────────────────────────────────────────────────────────────

export interface Moments {
  n: number;
  mean: number;
  /** Sample variance (n − 1). */
  variance: number;
}

export interface VariantStats {
  samples: number;
  /** The decision metric (success rate or mean score). */
  metric: Moments;
  latency: Moments;
}

export function moments(values: readonly number[]): Moments {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, variance: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, variance };
}

export function variantStats(samples: readonly CanarySample[], variant: CanaryVariant, metric: CanaryRule['metric']): VariantStats {
  const mine = samples.filter((s) => s.variant === variant);
  const values =
    metric === 'score'
      ? mine.flatMap((s) => (typeof s.score === 'number' ? [s.score] : []))
      : mine.flatMap((s) => (typeof s.ok === 'boolean' ? [s.ok ? 1 : 0] : []));
  return {
    samples: mine.length,
    metric: moments(values),
    latency: moments(mine.flatMap((s) => (typeof s.latencyMs === 'number' ? [s.latencyMs] : []))),
  };
}

/** Inverse standard normal CDF (Acklam's approximation, |error| < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (p <= 0 || p >= 1) throw new Error('p must be in (0, 1)');
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
    (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
}

export interface CanaryDecision {
  action: 'promote' | 'rollback' | 'continue' | 'hold';
  reason: string;
  /** Candidate − baseline on the rule's metric. */
  delta: number | null;
  /** Confidence interval of Δ at the current boundary. */
  interval: [number, number] | null;
  /** Critical z at this look (O'Brien-Fleming). */
  zCritical: number;
  /** Elapsed share of the observation window, 0-1. */
  informationFraction: number;
  latencyDeltaMs: number | null;
  candidate: VariantStats;
  baseline: VariantStats;
}

const fmt = (x: number) => (Math.abs(x) < 1 ? x.toFixed(3) : x.toFixed(1));

/**
 * Decide from the samples so far. `informationFraction` is the elapsed share
 * of the observation window (1 or more = the window is over).
 */
export function decideCanary(samples: readonly CanarySample[], rule: CanaryRule, informationFraction: number): CanaryDecision {
  const t = Math.min(1, Math.max(informationFraction, 0.01));
  const zCritical = normalQuantile(1 - rule.alpha / 2) / Math.sqrt(t);
  const candidate = variantStats(samples, 'candidate', rule.metric);
  const baseline = variantStats(samples, 'baseline', rule.metric);
  const windowOver = informationFraction >= 1;
  const base = { zCritical, informationFraction: Math.min(1, informationFraction), candidate, baseline };

  const enough = candidate.metric.n >= rule.min_samples && baseline.metric.n >= rule.min_samples;
  if (!enough) {
    return {
      ...base,
      action: windowOver ? 'hold' : 'continue',
      reason: `need ${rule.min_samples} ${rule.metric} samples per side (candidate ${candidate.metric.n}, baseline ${baseline.metric.n})`,
      delta: null,
      interval: null,
      latencyDeltaMs: null,
    };
  }

  const delta = candidate.metric.mean - baseline.metric.mean;
  const se = Math.max(Math.sqrt(candidate.metric.variance / candidate.metric.n + baseline.metric.variance / baseline.metric.n), 1e-9);
  const interval: [number, number] = [delta - zCritical * se, delta + zCritical * se];

  let latencyDeltaMs: number | null = null;
  let latencyLow: number | null = null;
  if (candidate.latency.n >= 2 && baseline.latency.n >= 2) {
    latencyDeltaMs = candidate.latency.mean - baseline.latency.mean;
    const seL = Math.max(Math.sqrt(candidate.latency.variance / candidate.latency.n + baseline.latency.variance / baseline.latency.n), 1e-9);
    latencyLow = latencyDeltaMs - zCritical * seL;
  }
  const out = { ...base, delta, interval, latencyDeltaMs };
  const ci = `Δ ${fmt(delta)} (CI ${fmt(interval[0])}..${fmt(interval[1])}, z* ${zCritical.toFixed(2)})`;

  if (interval[1] < 0) return { ...out, action: 'rollback', reason: `candidate ${rule.metric} significantly worse: ${ci}` };
  if (rule.max_latency_increase_ms !== undefined && latencyLow !== null && latencyLow > rule.max_latency_increase_ms) {
    return {
      ...out,
      action: 'rollback',
      reason: `candidate latency +${latencyDeltaMs!.toFixed(0)} ms, significantly above the +${rule.max_latency_increase_ms} ms limit`,
    };
  }
  if (!windowOver) return { ...out, action: 'continue', reason: `window ${Math.round(t * 100)}% elapsed: ${ci}` };
  if (interval[0] > rule.min_delta) return { ...out, action: 'promote', reason: `candidate better than baseline by more than ${rule.min_delta}: ${ci}` };
  return { ...out, action: 'hold', reason: `no significant difference above ${rule.min_delta} at the end of the window: ${ci}` };
}
