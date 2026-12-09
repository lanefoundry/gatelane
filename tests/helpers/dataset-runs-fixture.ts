/**
 * Raw-SQL fixture for dataset runs at production-like scale: one dataset with
 * `items` items, `runs` runs linking every item to its own trace, each trace
 * with `observationsPerTrace` observations and a few scores, plus unrelated
 * traffic (unlinked traces in the same project, the same trace ids in another
 * project). Returns the per-run aggregates computed independently in JS, as
 * listRunsWithStats is expected to report them.
 */
import type { createD1 } from "./d1-sqlite.js";

export interface RunsFixtureOptions {
  runs: number;
  items: number;
  observationsPerTrace: number;
  /** Unlinked traces (with observations and scores) in the same project. */
  noiseTraces?: number;
  projectId?: string;
  datasetName?: string;
}

export interface ExpectedRunStats {
  name: string;
  itemCount: number;
  avgLatencyMs: number | null;
  totalCostUsd: number | null;
  scores: Record<string, { avg: number; count: number }>;
}

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();

/** Deterministic pseudo-random integers (mulberry32). */
function rng(seed: number) {
  let a = seed;
  return (n: number) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

export function seedRunsFixture(db: ReturnType<typeof createD1>, o: RunsFixtureOptions) {
  const raw = db.raw;
  const projectId = o.projectId ?? "p-bench";
  const datasetName = o.datasetName ?? "golden";
  const datasetId = `${projectId}-ds`;
  const rand = rng(42);
  raw.exec("BEGIN");
  raw.prepare("INSERT OR IGNORE INTO projects (id, name) VALUES (?, ?)").run(projectId, projectId);
  raw.prepare("INSERT OR IGNORE INTO projects (id, name) VALUES ('p-other', 'p-other')").run();
  raw.prepare("INSERT INTO eval_datasets (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .run(datasetId, projectId, datasetName, iso(0), iso(0));
  const item = raw.prepare(
    "INSERT INTO eval_dataset_items (id, project_id, dataset_id, input, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'ACTIVE', ?, ?)",
  );
  for (let i = 0; i < o.items; i++) item.run(`${projectId}-item-${i}`, projectId, datasetId, JSON.stringify(`q${i}`), iso(i), iso(i));

  const run = raw.prepare(
    "INSERT INTO dataset_runs (id, project_id, dataset_id, name, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', ?, ?)",
  );
  const link = raw.prepare(
    `INSERT INTO dataset_run_items (id, project_id, run_id, dataset_item_id, trace_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const trace = raw.prepare("INSERT OR IGNORE INTO traces (id, project_id, name, output, timestamp) VALUES (?, ?, 'qa', ?, ?)");
  const obs = raw.prepare(
    `INSERT INTO observations (id, project_id, trace_id, type, name, start_time, end_time, cost_usd)
     VALUES (?, ?, ?, 'generation', 'llm', ?, ?, ?)`,
  );
  const score = raw.prepare(
    `INSERT INTO scores (id, project_id, trace_id, name, value, string_value, data_type, timestamp)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  let seq = 0;
  /** Ingest one trace; returns its latency (ms, null without ended observations), cost and numeric scores. */
  const ingest = (pid: string, traceId: string, withData: boolean) => {
    trace.run(traceId, pid, JSON.stringify(`answer ${traceId}`), iso(0));
    if (!withData) return { latency: null, cost: null, scores: [] as Array<[string, number]> };
    const base = rand(10_000_000);
    let minStart = Infinity;
    let maxEnd = -Infinity;
    let cost: number | null = null;
    for (let k = 0; k < o.observationsPerTrace; k++) {
      const start = base + rand(5_000);
      const end = start + 1 + rand(20_000);
      const c = k % 3 === 2 ? null : (1 + rand(1000)) / 1_000_000;
      obs.run(`obs-${seq++}`, pid, traceId, iso(start), iso(end), c);
      minStart = Math.min(minStart, start);
      maxEnd = Math.max(maxEnd, end);
      if (c !== null) cost = (cost ?? 0) + c;
    }
    const acc = rand(101) / 100;
    const helpful = rand(2);
    score.run(`sc-${seq++}`, pid, traceId, "accuracy", acc, null, "NUMERIC", iso(1));
    score.run(`sc-${seq++}`, pid, traceId, "helpful", helpful, null, "BOOLEAN", iso(2));
    score.run(`sc-${seq++}`, pid, traceId, "label", null, rand(2) ? "good" : "bad", "CATEGORICAL", iso(3));
    return { latency: maxEnd - minStart, cost, scores: [["accuracy", acc], ["helpful", helpful]] as Array<[string, number]> };
  };

  const expected: ExpectedRunStats[] = [];
  /** Per linked trace: its latency (rounded ms) and cost, as compareRuns reports them per cell. */
  const traces = new Map<string, { latencyMs: number | null; costUsd: number | null }>();
  for (let r = 0; r < o.runs; r++) {
    const runId = `${projectId}-run-${r}`;
    const name = `run-${String(r).padStart(3, "0")}`;
    run.run(runId, projectId, datasetId, name, iso(1_000 * r), iso(1_000 * r));
    // Run 0 links traces without observations or scores; every run re-links item 0 to the same trace.
    const ingested = r !== 0;
    const lat: number[] = [];
    let cost: number | null = null;
    const sc: Record<string, { sum: number; count: number }> = {};
    for (let i = 0; i < o.items; i++) {
      const traceId = `${runId}-trace-${i}`;
      const t = ingest(projectId, traceId, ingested);
      traces.set(traceId, { latencyMs: t.latency, costUsd: t.cost });
      link.run(`${runId}-link-${i}`, projectId, runId, `${projectId}-item-${i}`, traceId, iso(1_000 * r + i), iso(1_000 * r + i));
      if (i === 0) link.run(`${runId}-relink-${i}`, projectId, runId, `${projectId}-item-${i}`, traceId, iso(1_000 * r + o.items), iso(1_000 * r + o.items));
      if (t.latency !== null) lat.push(t.latency);
      if (t.cost !== null) cost = (cost ?? 0) + t.cost;
      for (const [n, v] of t.scores) {
        const s = (sc[n] ??= { sum: 0, count: 0 });
        s.sum += v;
        s.count += 1;
      }
    }
    expected.push({
      name, itemCount: o.items,
      avgLatencyMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
      totalCostUsd: cost,
      scores: Object.fromEntries(Object.entries(sc).map(([n, s]) => [n, { avg: s.sum / s.count, count: s.count }])),
    });
  }
  // Unrelated traffic: unlinked traces in the project, and the run trace ids reused by another project.
  for (let n = 0; n < (o.noiseTraces ?? 0); n++) ingest(projectId, `${projectId}-noise-${n}`, true);
  ingest("p-other", `${projectId}-run-1-trace-0`, true);
  raw.exec("COMMIT");
  return { projectId, datasetName, datasetId, traces, expected: expected.reverse() /* newest first */ };
}
