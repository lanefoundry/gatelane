/**
 * Canary traffic split, client side (P8).
 *
 * `canaryBucket` / `chooseVariant` match the Worker and the Python SDK
 * (`gatelane_sdk.canary_bucket`): SHA-256(`<canaryId>:<key>`), first 4 bytes
 * as a big-endian uint32, mod 10000. The same key always gets the same side.
 *
 * `CanaryRouter` picks the side locally from the canary's current traffic
 * share (fetched at most every `ttlMs`) and reports how each request went,
 * so the Worker can promote or roll back on the numbers.
 *
 * ```ts
 * const router = new CanaryRouter({ endpoint, token, canaryId });
 * const { variant } = await router.route(userId);
 * const t = Date.now();
 * const answer = variant === 'candidate' ? await newAgent(q) : await oldAgent(q);
 * await router.record({ variant, ok: !answer.error, latencyMs: Date.now() - t });
 * ```
 */

export type CanaryVariant = 'candidate' | 'baseline';

export async function canaryBucket(canaryId: string, key: string): Promise<number> {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${canaryId}:${key}`)));
  return (((h[0]! << 24) | (h[1]! << 16) | (h[2]! << 8) | h[3]!) >>> 0) % 10000;
}

export async function chooseVariant(
  canary: { id: string; trafficPercent: number; state?: string },
  key: string,
): Promise<CanaryVariant> {
  if (canary.state === 'rolled_back' || canary.state === 'failed') return 'baseline';
  if (canary.state === 'promoted') return 'candidate';
  return (await canaryBucket(canary.id, key)) < Math.round(canary.trafficPercent * 100) ? 'candidate' : 'baseline';
}

export type CanarySampleInput = {
  readonly variant: CanaryVariant;
  readonly ok?: boolean;
  /** Quality score in [0, 1]. */
  readonly score?: number;
  readonly latencyMs?: number;
};

export type CanaryRouterOptions = {
  /** Base URL of the gatelane Worker, no trailing slash. */
  readonly endpoint: string;
  readonly token: string;
  readonly canaryId: string;
  /** How long to reuse the canary's traffic share. Defaults to 30 s. */
  readonly ttlMs?: number;
  readonly fetchImpl?: typeof fetch;
};

export class CanaryRouter {
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private cached: { at: number; canary: { id: string; trafficPercent: number; state: string } } | null = null;

  constructor(private readonly opts: CanaryRouterOptions) {
    this.endpoint = opts.endpoint.replace(/\/$/, '');
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private headers() {
    return { Authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/json' };
  }

  private async canary() {
    const ttl = this.opts.ttlMs ?? 30_000;
    if (this.cached && Date.now() - this.cached.at < ttl) return this.cached.canary;
    const res = await this.fetchImpl(`${this.endpoint}/v1/canaries/${encodeURIComponent(this.opts.canaryId)}`, { headers: this.headers() });
    if (!res.ok) {
      // Keep serving with the last known share; with none, stay on the baseline.
      if (this.cached) return this.cached.canary;
      return { id: this.opts.canaryId, trafficPercent: 0, state: 'unknown' };
    }
    const c = (await res.json()) as { id: string; trafficPercent: number; state: string };
    this.cached = { at: Date.now(), canary: { id: c.id, trafficPercent: c.trafficPercent, state: c.state } };
    return this.cached.canary;
  }

  /** Which side serves this key (a user, session or request id). */
  async route(key: string): Promise<{ variant: CanaryVariant; trafficPercent: number; state: string }> {
    const c = await this.canary();
    return { variant: await chooseVariant(c, key), trafficPercent: c.trafficPercent, state: c.state };
  }

  /** Report how requests went. Returns the number the Worker accepted. */
  async record(samples: CanarySampleInput | readonly CanarySampleInput[]): Promise<number> {
    const list = Array.isArray(samples) ? samples : [samples];
    const res = await this.fetchImpl(`${this.endpoint}/v1/canaries/${encodeURIComponent(this.opts.canaryId)}/samples`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ samples: list }),
    });
    if (!res.ok) throw new Error(`gatelane: recording canary samples failed: HTTP ${res.status} ${await res.text()}`);
    return ((await res.json()) as { accepted: number }).accepted;
  }
}
