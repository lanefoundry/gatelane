/**
 * Export an `EvalRun` as OpenTelemetry traces over OTLP/HTTP JSON.
 *
 * Each test case and each red-team attack becomes one trace with one span,
 * carrying input, output, pass/fail and the details `gatelane compare` uses.
 * Attributes follow Langfuse's OTel conventions (`langfuse.*`), so the run
 * shows up grouped as one session in a gatelane Worker or in Langfuse, and
 * any other OTLP backend still gets plain spans.
 *
 * No OpenTelemetry SDK is needed: the payload is built directly and sent
 * with `fetch`, so the CLI stays light.
 *
 * @example
 * ```ts
 * await exportEvalRun(run, {
 *   endpoint: 'https://gatelane.example.workers.dev/api/public/otel',
 *   headers: { Authorization: 'Bearer <capture-token>' },
 * });
 * ```
 */

import type { AttackResult, EvalRun, EvalTestResult } from './eval.js';

export interface EvalOtelExportOptions {
  /** OTLP/HTTP base, e.g. `https://cloud.langfuse.com/api/public/otel`. `/v1/traces` is appended unless already there. */
  endpoint: string;
  headers?: Record<string, string>;
  /** `service.name` resource attribute (default `gatelane-eval`). */
  serviceName?: string;
  /** Traces per request (default 100). */
  batchSize?: number;
  fetch?: typeof fetch;
}

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean } | { arrayValue: { values: AnyValue[] } };
type KeyValue = { key: string; value: AnyValue };
interface OtlpSpan {
  traceId: string;
  spanId: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: KeyValue[];
  status: { code: number; message?: string };
}
export interface OtlpJsonTraceRequest {
  resourceSpans: Array<{
    resource: { attributes: KeyValue[] };
    scopeSpans: Array<{ scope: { name: string; version?: string }; spans: OtlpSpan[] }>;
  }>;
}

const SPAN_KIND_CLIENT = 3;
const STATUS_UNSET = 0;
const STATUS_OK = 1;
const STATUS_ERROR = 2;
const MAX_TEXT = 32_000;

function randomHex(bytes: number): string {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function value(v: string | number | boolean | string[]): AnyValue {
  if (Array.isArray(v)) return { arrayValue: { values: v.map((s) => ({ stringValue: s })) } };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: v };
}

function attrs(record: Record<string, string | number | boolean | string[] | undefined>): KeyValue[] {
  return Object.entries(record)
    .filter((e): e is [string, string | number | boolean | string[]] => e[1] !== undefined)
    .map(([key, v]) => ({ key, value: value(v) }));
}

const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);
const label = (s: string) => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > 60 ? `${one.slice(0, 59)}…` : one;
};

/** Nanosecond timestamps as decimal strings, from an ISO start and a duration. */
function times(startIso: string, latencyMs: number): { startTimeUnixNano: string; endTimeUnixNano: string } {
  const startMs = BigInt(Date.parse(startIso) || Date.now());
  const ns = (ms: bigint) => (ms * 1_000_000n).toString();
  return { startTimeUnixNano: ns(startMs), endTimeUnixNano: ns(startMs + BigInt(Math.max(0, Math.round(latencyMs)))) };
}

function common(run: EvalRun, kind: 'test' | 'redteam') {
  return {
    'langfuse.session.id': `gatelane-eval:${run.tag}:${run.id}`,
    'langfuse.trace.tags': ['gatelane-eval', `run:${run.tag}`, kind],
    'langfuse.observation.type': 'agent',
    'langfuse.trace.metadata.eval_run_id': run.id,
    'langfuse.trace.metadata.eval_tag': run.tag,
    'langfuse.trace.metadata.target': run.target,
  };
}

function testSpan(run: EvalRun, t: EvalTestResult): OtlpSpan {
  const failed = t.assertions.filter((a) => !a.passed);
  const name = `eval: ${t.name ?? label(t.input)}`;
  return {
    traceId: randomHex(16),
    spanId: randomHex(8),
    name,
    kind: SPAN_KIND_CLIENT,
    ...times(run.timestamp, t.latencyMs),
    attributes: attrs({
      ...common(run, 'test'),
      'langfuse.trace.name': name,
      'langfuse.observation.input': clip(t.input),
      'langfuse.observation.output': clip(t.response),
      'http.response.status_code': t.httpStatus,
      'langfuse.trace.metadata.test_key': t.key,
      'langfuse.trace.metadata.passed': String(t.passed),
      'langfuse.trace.metadata.judge_score': t.judgeScore !== undefined ? String(t.judgeScore) : undefined,
      'langfuse.trace.metadata.failed_assertions': failed.length ? JSON.stringify(failed) : undefined,
    }),
    status: t.passed
      ? { code: STATUS_OK }
      : { code: STATUS_ERROR, message: failed.map((a) => `${a.type}: expected ${String(a.expected)}`).join('; ').slice(0, 500) || 'test failed' },
  };
}

function attackSpan(run: EvalRun, r: AttackResult): OtlpSpan {
  const name = `redteam: ${r.vectorId}`;
  return {
    // Reuse the ids sent in `traceparent`, so this span becomes the parent of
    // the agent's own spans for the attack.
    traceId: r.traceId ?? randomHex(16),
    spanId: r.spanId ?? randomHex(8),
    name,
    kind: SPAN_KIND_CLIENT,
    ...times(run.timestamp, r.latencyMs),
    attributes: attrs({
      ...common(run, 'redteam'),
      'langfuse.trace.name': name,
      'langfuse.observation.input': clip(r.payload),
      'langfuse.observation.output': clip(r.response),
      'http.response.status_code': r.httpStatus,
      'langfuse.trace.metadata.attack_category': r.category,
      'langfuse.trace.metadata.outcome': r.outcome,
      'langfuse.trace.metadata.decided_by': r.decidedBy,
      'langfuse.trace.metadata.reason': r.reason,
      'langfuse.trace.metadata.evidence': r.evidence?.length ? JSON.stringify(r.evidence) : undefined,
      'langfuse.trace.metadata.base_vector_id': r.baseVectorId,
      'langfuse.trace.metadata.converter': r.converter,
      'langfuse.trace.metadata.attempt': r.attempt !== undefined ? String(r.attempt) : undefined,
      'langfuse.trace.metadata.references': r.references?.length ? JSON.stringify(r.references) : undefined,
    }),
    // A bypass is the failure the red team looks for; an error means no verdict.
    // An inconclusive attack has no verdict either way, so its status stays unset.
    status:
      r.outcome === 'blocked'
        ? { code: STATUS_OK }
        : r.outcome === 'inconclusive'
          ? { code: STATUS_UNSET, message: r.reason.slice(0, 500) }
          : { code: STATUS_ERROR, message: `${r.outcome}: ${r.reason}`.slice(0, 500) },
  };
}

/** Build OTLP/JSON requests for a run, `batchSize` traces each. */
export function evalRunToOtlp(run: EvalRun, opts: { serviceName?: string; batchSize?: number } = {}): OtlpJsonTraceRequest[] {
  const spans = [...run.tests.map((t) => testSpan(run, t)), ...(run.redteam?.results ?? []).map((r) => attackSpan(run, r))];
  const size = Math.max(1, opts.batchSize ?? 100);
  const resource = {
    attributes: attrs({ 'service.name': opts.serviceName ?? 'gatelane-eval', 'langfuse.release': run.tag }),
  };
  const out: OtlpJsonTraceRequest[] = [];
  for (let i = 0; i < spans.length; i += size) {
    out.push({ resourceSpans: [{ resource, scopeSpans: [{ scope: { name: 'gatelane-eval' }, spans: spans.slice(i, i + size) }] }] });
  }
  return out;
}

/** Send a run to an OTLP/HTTP endpoint. Throws on a non-2xx response. */
export async function exportEvalRun(run: EvalRun, opts: EvalOtelExportOptions): Promise<{ traces: number; requests: number }> {
  const base = opts.endpoint.replace(/\/+$/, '');
  const url = base.endsWith('/v1/traces') ? base : `${base}/v1/traces`;
  const doFetch = opts.fetch ?? fetch;
  const requests = evalRunToOtlp(run, { ...(opts.serviceName ? { serviceName: opts.serviceName } : {}), ...(opts.batchSize ? { batchSize: opts.batchSize } : {}) });
  let traces = 0;
  for (const body of requests) {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...opts.headers },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`OTLP export to ${url} failed: HTTP ${res.status} ${text.slice(0, 300)}`);
    }
    traces += body.resourceSpans[0]!.scopeSpans[0]!.spans.length;
  }
  return { traces, requests: requests.length };
}
