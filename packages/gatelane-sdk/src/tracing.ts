/**
 * Tracing SDK (P6): `trace()`, `observe()`, `startObservation()`, `wrapOpenAI()`.
 *
 * Spans go out as OTLP/HTTP JSON with the Langfuse / GenAI attributes the
 * gatelane Worker (and Langfuse itself) read, so the same code can send to
 * either. Nesting follows the async call stack (AsyncLocalStorage).
 *
 * ```ts
 * import { configureTracing, trace, observe, wrapOpenAI } from '@lanefoundry/gatelane-sdk/tracing';
 *
 * configureTracing({ endpoint: 'https://gatelane.example.workers.dev', token: process.env.GATELANE_TOKEN });
 * const openai = wrapOpenAI(new OpenAI());
 * const inputFilter = observe(async (q: string) => ({ blocked: /ignore previous/i.test(q) }), {
 *   name: 'input-filter', asType: 'guardrail',
 * });
 *
 * await trace('support-chat', async () => {
 *   if ((await inputFilter(question)).blocked) return 'Sorry, I cannot help with that.';
 *   return (await openai.chat.completions.create({ model: 'gpt-5-mini', messages })).choices[0].message.content;
 * }, { userId, sessionId });
 * ```
 *
 * Guardrail observations become `guardrail.blocked` scores on the Worker when
 * their output says blocked / flagged / passed (see `guardrail-scores.ts`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export const OBSERVATION_TYPES = [
  'span', 'generation', 'event', 'agent', 'tool', 'chain', 'retriever', 'evaluator', 'embedding', 'guardrail',
] as const;
export type ObservationType = (typeof OBSERVATION_TYPES)[number];
export type ObservationLevel = 'DEBUG' | 'DEFAULT' | 'WARNING' | 'ERROR';

export type Usage = { input?: number; output?: number; total?: number; cacheRead?: number };

export type ObservationUpdate = {
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
  level?: ObservationLevel;
  statusMessage?: string;
  model?: string;
  modelParameters?: Record<string, unknown>;
  usage?: Usage;
  /** Total cost in USD. */
  cost?: number;
  promptName?: string;
  promptVersion?: number;
};

export type TraceUpdate = {
  name?: string;
  userId?: string;
  sessionId?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  input?: unknown;
  output?: unknown;
  release?: string;
  version?: string;
};

export type TracingOptions = {
  /** gatelane Worker base URL; spans go to `<endpoint>/v1/otel/v1/traces`. */
  endpoint?: string;
  /** Full OTLP traces URL instead (e.g. Langfuse `/api/public/otel/v1/traces`). */
  otlpUrl?: string;
  /** Capture token, sent as `Authorization: Bearer`. */
  token?: string;
  /** Extra headers (e.g. Langfuse `Authorization: Basic ...`). */
  headers?: Record<string, string>;
  environment?: string;
  release?: string;
  serviceName?: string;
  /** Send when this many spans are waiting. Default 50. */
  flushAt?: number;
  /** Send waiting spans at least this often. Default 1000 ms. */
  flushIntervalMs?: number;
  /** Record function arguments / return values by default. Default true. */
  captureIO?: boolean;
  /** Called when an export fails; tracing never throws into your code. */
  onError?: (err: unknown) => void;
  fetchImpl?: typeof fetch;
  /** Turn tracing off (calls still run, nothing is recorded). */
  enabled?: boolean;
};

type AttrValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
type OtlpSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: { key: string; value: AttrValue }[];
  status: { code: number; message?: string };
};

function hex(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const nowNano = () => `${BigInt(Date.now()) * 1_000_000n}`;

function json(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));
  } catch {
    return String(v);
  }
}

function attr(key: string, v: unknown): { key: string; value: AttrValue } | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return { key, value: { boolValue: v } };
  if (typeof v === 'number') return { key, value: Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v } };
  return { key, value: { stringValue: json(v) } };
}

class Exporter {
  private queue: OtlpSpan[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflight = new Set<Promise<void>>();

  constructor(readonly opts: TracingOptions) {
    const every = opts.flushIntervalMs ?? 1000;
    if (every > 0) {
      this.timer = setInterval(() => void this.flush(), every);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  url(): string | null {
    if (this.opts.otlpUrl) return this.opts.otlpUrl;
    if (this.opts.endpoint) return `${this.opts.endpoint.replace(/\/$/, '')}/v1/otel/v1/traces`;
    return null;
  }

  push(span: OtlpSpan) {
    this.queue.push(span);
    if (this.queue.length >= (this.opts.flushAt ?? 50)) void this.flush();
  }

  flush(): Promise<void> {
    const url = this.url();
    const batch = this.queue.splice(0);
    if (!url || batch.length === 0) return Promise.all(this.inflight).then(() => undefined);
    const resource = [
      attr('service.name', this.opts.serviceName ?? 'gatelane-app'),
      attr('langfuse.environment', this.opts.environment),
      attr('langfuse.release', this.opts.release),
    ].filter((a): a is NonNullable<typeof a> => a !== null);
    const body = { resourceSpans: [{ resource: { attributes: resource }, scopeSpans: [{ scope: { name: 'gatelane-sdk' }, spans: batch }] }] };
    const p = (this.opts.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(this.opts.token ? { Authorization: `Bearer ${this.opts.token}` } : {}),
        ...this.opts.headers,
      },
      body: JSON.stringify(body),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`gatelane tracing export: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      })
      .catch((err) => (this.opts.onError ?? ((e) => console.warn(String(e))))(err))
      .finally(() => this.inflight.delete(p));
    this.inflight.add(p);
    return Promise.all(this.inflight).then(() => undefined);
  }

  async shutdown() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
}

let exporter: Exporter | null = null;

/** Set where spans go. Call once at startup; calling again replaces the settings. */
export function configureTracing(opts: TracingOptions): void {
  if (exporter) void exporter.shutdown();
  exporter = opts.enabled === false ? null : new Exporter(opts);
}

/** Send every span recorded so far. Call before a short-lived process exits. */
export async function flushTracing(): Promise<void> {
  await exporter?.flush();
}

export async function shutdownTracing(): Promise<void> {
  await exporter?.shutdown();
  exporter = null;
}

type TraceState = { traceId: string; attrs: TraceUpdate; rootSpanId: string };

/** One observation (span). End it with `end()`; `observe()` and `trace()` do that for you. */
export class Observation {
  readonly spanId = hex(8);
  readonly traceId: string;
  private readonly start = nowNano();
  private data: ObservationUpdate = {};
  private ended = false;

  constructor(
    readonly name: string,
    readonly asType: ObservationType,
    readonly parent: Observation | null,
    readonly traceState: TraceState,
  ) {
    this.traceId = traceState.traceId;
  }

  update(u: ObservationUpdate): this {
    this.data = { ...this.data, ...u, metadata: { ...this.data.metadata, ...u.metadata } };
    return this;
  }

  /** Set trace-level fields (user, session, tags, ...) from anywhere inside the trace. */
  updateTrace(u: TraceUpdate): this {
    Object.assign(this.traceState.attrs, { ...u, metadata: { ...this.traceState.attrs.metadata, ...u.metadata } });
    return this;
  }

  end(u?: ObservationUpdate): void {
    if (u) this.update(u);
    if (this.ended) return;
    this.ended = true;
    if (!exporter) return;
    const d = this.data;
    const t = this.traceState.attrs;
    const isRoot = this.parent === null;
    const usage = d.usage;
    const attributes = [
      attr('langfuse.observation.type', this.asType),
      attr('langfuse.observation.input', d.input),
      attr('langfuse.observation.output', d.output),
      attr('langfuse.observation.level', d.level),
      attr('langfuse.observation.status_message', d.statusMessage),
      attr('langfuse.observation.model.name', d.model),
      attr('langfuse.observation.model.parameters', d.modelParameters),
      attr('langfuse.observation.prompt.name', d.promptName),
      attr('langfuse.observation.prompt.version', d.promptVersion),
      attr('langfuse.observation.cost', d.cost),
      attr('gen_ai.usage.input_tokens', usage?.input),
      attr('gen_ai.usage.output_tokens', usage?.output),
      attr('gen_ai.usage.cache_read.input_tokens', usage?.cacheRead),
      ...Object.entries(d.metadata ?? {}).map(([k, v]) => attr(`langfuse.observation.metadata.${k}`, v)),
      // Trace-level fields go on every span: the Worker merges them per trace.
      attr('langfuse.trace.name', isRoot ? (t.name ?? this.name) : t.name),
      attr('langfuse.user.id', t.userId),
      attr('langfuse.session.id', t.sessionId),
      attr('langfuse.trace.tags', t.tags),
      attr('langfuse.release', t.release),
      attr('langfuse.version', t.version),
      ...(isRoot ? [attr('langfuse.trace.input', t.input), attr('langfuse.trace.output', t.output)] : []),
      ...Object.entries(t.metadata ?? {}).map(([k, v]) => attr(`langfuse.trace.metadata.${k}`, v)),
    ].filter((a): a is NonNullable<typeof a> => a !== null);
    exporter.push({
      traceId: this.traceId,
      spanId: this.spanId,
      ...(this.parent ? { parentSpanId: this.parent.spanId } : {}),
      name: this.name,
      kind: 1,
      startTimeUnixNano: this.start,
      endTimeUnixNano: nowNano(),
      attributes,
      status: d.level === 'ERROR' ? { code: 2, ...(d.statusMessage ? { message: d.statusMessage } : {}) } : { code: 0 },
    });
  }
}

const current = new AsyncLocalStorage<Observation>();

/** The observation running now, if any. */
export function getCurrentObservation(): Observation | undefined {
  return current.getStore();
}

export function updateCurrentObservation(u: ObservationUpdate): void {
  current.getStore()?.update(u);
}

export function updateCurrentTrace(u: TraceUpdate): void {
  current.getStore()?.updateTrace(u);
}

/** Start an observation under the current one (or a new trace). You must call `end()`. */
export function startObservation(name: string, opts: { asType?: ObservationType; input?: unknown; traceId?: string } = {}): Observation {
  const parent = current.getStore() ?? null;
  const state: TraceState = parent?.traceState ?? { traceId: opts.traceId ?? hex(16), attrs: {}, rootSpanId: '' };
  const obs = new Observation(name, opts.asType ?? 'span', parent, state);
  if (!parent) state.rootSpanId = obs.spanId;
  if (opts.input !== undefined) obs.update({ input: opts.input });
  return obs;
}

function errorUpdate(err: unknown): ObservationUpdate {
  return { level: 'ERROR', statusMessage: err instanceof Error ? err.message : String(err) };
}

/** Run `fn` inside a new observation that ends when `fn` settles. */
export async function withObservation<T>(
  name: string,
  opts: { asType?: ObservationType; input?: unknown },
  fn: (obs: Observation) => T | Promise<T>,
  captureOutput = true,
): Promise<T> {
  const obs = startObservation(name, opts);
  try {
    const out = await current.run(obs, () => fn(obs));
    obs.end(captureOutput && out !== undefined ? { output: out } : undefined);
    return out;
  } catch (err) {
    obs.end(errorUpdate(err));
    throw err;
  }
}

/**
 * Run `fn` as the root of a new trace (or as a span when already inside one).
 * Trace fields (user, session, tags, metadata) can be given here or set later
 * with `updateCurrentTrace()`.
 */
export async function trace<T>(name: string, fn: (obs: Observation) => T | Promise<T>, attrs: TraceUpdate & { input?: unknown } = {}): Promise<T> {
  return withObservation(name, { asType: 'span', ...(attrs.input !== undefined ? { input: attrs.input } : {}) }, async (obs) => {
    obs.updateTrace(attrs);
    const out = await fn(obs);
    if (obs.parent === null && obs.traceState.attrs.output === undefined && out !== undefined) obs.updateTrace({ output: out });
    return out;
  });
}

export type ObserveOptions = {
  name?: string;
  asType?: ObservationType;
  /** Record arguments as input / the return value as output. Defaults to `configureTracing({captureIO})`. */
  captureInput?: boolean;
  captureOutput?: boolean;
};

/** Wrap a function so each call is an observation. Use `asType: 'guardrail'` for safety checks. */
export function observe<A extends unknown[], R>(fn: (...args: A) => R, opts: ObserveOptions = {}): (...args: A) => Promise<Awaited<R>> {
  const name = opts.name ?? (fn.name || 'anonymous');
  return (...args: A) => {
    const io = exporter?.opts.captureIO ?? true;
    const input = (opts.captureInput ?? io) ? (args.length === 1 ? args[0] : args) : undefined;
    return withObservation(name, { asType: opts.asType ?? 'span', input }, () => fn(...args) as Awaited<R>, opts.captureOutput ?? io);
  };
}

// ─── OpenAI ─────────────────────────────────────────────────────────────────

const PARAM_KEYS = ['temperature', 'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'top_p', 'frequency_penalty', 'presence_penalty', 'seed', 'stop', 'reasoning_effort', 'tool_choice'];

function params(body: Record<string, unknown>) {
  const p: Record<string, unknown> = {};
  for (const k of PARAM_KEYS) if (body[k] !== undefined) p[k] = body[k];
  return Object.keys(p).length ? p : undefined;
}

type OpenAIUsage = { prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number; total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number }; input_tokens_details?: { cached_tokens?: number } };

function usageOf(u: OpenAIUsage | undefined): Usage | undefined {
  if (!u) return undefined;
  const input = u.prompt_tokens ?? u.input_tokens;
  const output = u.completion_tokens ?? u.output_tokens;
  const cacheRead = u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens;
  return { ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}), ...(cacheRead ? { cacheRead } : {}) };
}

type Create = (body: Record<string, unknown>, ...rest: unknown[]) => Promise<unknown>;

function wrapCreate(create: Create, self: unknown, name: string, kind: 'chat' | 'responses'): Create {
  return async (body, ...rest) => {
    const obs = startObservation(name, { asType: 'generation', input: kind === 'chat' ? body['messages'] : body['input'] });
    obs.update({ model: String(body['model'] ?? ''), ...(params(body) ? { modelParameters: params(body)! } : {}) });
    let res: unknown;
    try {
      res = await current.run(obs, () => create.call(self, body, ...rest));
    } catch (err) {
      obs.end(errorUpdate(err));
      throw err;
    }
    if (body['stream'] === true && res && typeof (res as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
      return streamed(res as AsyncIterable<Record<string, unknown>>, obs, kind);
    }
    const r = res as Record<string, unknown>;
    if (kind === 'chat') {
      const choice = (r['choices'] as { message?: unknown }[] | undefined)?.[0];
      obs.end({ output: choice?.message, model: String(r['model'] ?? body['model'] ?? ''), ...(usageOf(r['usage'] as OpenAIUsage) ? { usage: usageOf(r['usage'] as OpenAIUsage)! } : {}) });
    } else {
      obs.end({ output: r['output_text'] ?? r['output'], model: String(r['model'] ?? body['model'] ?? ''), ...(usageOf(r['usage'] as OpenAIUsage) ? { usage: usageOf(r['usage'] as OpenAIUsage)! } : {}) });
    }
    return res;
  };
}

/** Pass a stream through unchanged, recording the text and usage when it ends. */
function streamed(stream: AsyncIterable<Record<string, unknown>>, obs: Observation, kind: 'chat' | 'responses') {
  let text = '';
  let usage: Usage | undefined;
  const wrapped = {
    ...stream,
    async *[Symbol.asyncIterator]() {
      try {
        for await (const chunk of stream) {
          if (kind === 'chat') {
            const delta = (chunk['choices'] as { delta?: { content?: string } }[] | undefined)?.[0]?.delta?.content;
            if (delta) text += delta;
          } else if (chunk['type'] === 'response.output_text.delta') {
            text += String(chunk['delta'] ?? '');
          } else if (chunk['type'] === 'response.completed') {
            usage = usageOf((chunk['response'] as { usage?: OpenAIUsage } | undefined)?.usage);
          }
          if (chunk['usage']) usage = usageOf(chunk['usage'] as OpenAIUsage);
          yield chunk;
        }
        obs.end({ output: text, ...(usage ? { usage } : {}) });
      } catch (err) {
        obs.end(errorUpdate(err));
        throw err;
      }
    },
  };
  return Object.setPrototypeOf(wrapped, Object.getPrototypeOf(stream)) as unknown;
}

/**
 * Trace an OpenAI client: `chat.completions.create` and `responses.create`
 * become generations with model, messages, output and token usage. Streams
 * are passed through and recorded when they finish.
 */
export function wrapOpenAI<T extends object>(client: T, opts: { name?: string } = {}): T {
  const c = client as unknown as {
    chat?: { completions?: { create?: Create } };
    responses?: { create?: Create };
  };
  const chat = c.chat?.completions;
  if (chat?.create) {
    const orig = chat.create;
    chat.create = wrapCreate(orig, chat, opts.name ?? 'openai.chat.completions', 'chat');
  }
  if (c.responses?.create) {
    const orig = c.responses.create;
    c.responses.create = wrapCreate(orig, c.responses, opts.name ?? 'openai.responses', 'responses');
  }
  return client;
}
