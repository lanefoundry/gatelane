import { join } from "node:path";
import { describe, expect, it } from "vitest";
import worker from "../../apps/worker/src/worker.js";
import { createD1 } from "../helpers/d1-sqlite.js";

type Statement = ReturnType<ReturnType<typeof createD1>["prepare"]>;

function fixture(loseResponse = false) {
  const db = createD1(join(__dirname, "../../apps/worker/migrations"));
  let trips = 0;
  // Count D1 network calls, not statements inside a batch. The capture token
  // needs no auth query on the default project.
  function wrap(stmt: Statement) {
    return {
      stmt,
      bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
      first: (col?: string) => { trips++; return stmt.first(col); },
      run: () => { trips++; return stmt.run(); },
      all: () => { trips++; return stmt.all(); },
    };
  }
  const DB = {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (items: { stmt: Statement }[]) => {
      trips++;
      const result = await db.batch(items.map(({ stmt }) => stmt));
      if (loseResponse) throw new Error("lost response after commit");
      return result;
    },
  };
  async function call(path: string, batch?: unknown[], project = "default") {
    const res = await worker.fetch(
      new Request(`http://local${path}`, {
        method: batch ? "POST" : "GET",
        headers: {
          Authorization: "Bearer capture",
          "content-type": "application/json",
          "X-Gatelane-Project": project,
        },
        body: batch ? JSON.stringify({ batch }) : undefined,
      }),
      { DB, GATELANE_CAPTURE_TOKEN: "capture" } as never,
      {} as never,
    );
    expect(res.status).toBe(batch ? 207 : 200);
    return JSON.parse(await res.text());
  }
  const ingest = (batch: unknown[], project?: string) => call("/api/public/ingestion", batch, project);
  return { db, ingest, call, trips: () => trips };
}

const trace = { id: "t", type: "trace-create", body: { id: "trace", name: "ask" } };
const spans = Array.from({ length: 7 }, (_, i) => ({
  id: `span-${i}`, type: "span-create", body: { id: `s${i}`, traceId: "trace", name: `step-${i}` },
}));
const score = (name: string, value: number, dataType = "NUMERIC") => ({
  id: `event-${name}`, type: "score-create", body: { id: name, traceId: "trace", name, value, dataType },
});
const ground = score("judge.groundedness", 0.9);
const quality = score("judge.quality", 3);
const constraint = score("judge.constraint_ok", 0, "BOOLEAN");
const fullBatch = [trace, ...spans, ground, quality];

describe("Langfuse ingestion batches", () => {
  it("keeps the two trailing judge scores within six D1 calls and replays both batches idempotently", async () => {
    const { ingest, call, trips } = fixture();
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = trips();
      const result = await ingest(fullBatch);
      expect(result.errors).toEqual([]);
      expect(result.successes).toHaveLength(10);
      expect(trips() - before).toBeLessThanOrEqual(6);
      expect((await ingest([constraint])).errors).toEqual([]);
    }
    expect((await call("/v1/traces/trace")).observations).toHaveLength(7);
    const { scores } = await call("/v1/scores?traceId=trace");
    expect(scores).toHaveLength(3);
    for (const { body } of [ground, quality, constraint]) expect(scores).toContainEqual(expect.objectContaining(body));
  });

  it("reuses generated score IDs when the transaction commits but the response is lost", async () => {
    const { ingest, call } = fixture(true);
    const result = await ingest([trace, { ...ground, body: { ...ground.body, id: undefined } }]);
    expect(result.errors).toEqual([]);
    expect((await call("/v1/scores?traceId=trace")).scores).toHaveLength(1);
  });

  it("reports bad values per event without dropping adjacent scores or spans", async () => {
    const { ingest, call } = fixture();
    const bad = score("invalid", 2, "BOOLEAN");
    const result = await ingest([trace, ground, bad, ...spans, quality]);
    expect(result.errors).toEqual([expect.objectContaining({ id: bad.id, status: 400 })]);
    expect(result.successes).toHaveLength(10);
    expect((await call("/v1/traces/trace")).observations).toHaveLength(7);
    expect((await call("/v1/scores?traceId=trace")).scores).toHaveLength(2);
  });

  it("keeps an explicit cost supplied after a generation in the same batch", async () => {
    const { ingest, call } = fixture();
    const generation = { id: "g", traceId: "trace" };
    const result = await ingest([
      trace,
      { id: "create", type: "generation-create", body: { ...generation, model: "gpt-4o", usage: { input: 100, output: 50 } } },
      { id: "update", type: "generation-update", body: { ...generation, totalCost: 0.42 } },
      ground,
    ]);
    expect(result.errors).toEqual([]);
    const { observations } = await call("/v1/traces/trace");
    expect(observations).toEqual([expect.objectContaining({ id: "g", costUsd: 0.42 })]);
  });

  it("isolates a database failure and persists the other events after a batch rollback", async () => {
    const { db, ingest, call } = fixture();
    db.raw.exec(`CREATE TRIGGER fail_one BEFORE INSERT ON observations
      WHEN NEW.id = 's3' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;`);
    const result = await ingest(fullBatch);
    expect(result.errors).toEqual([expect.objectContaining({ id: "span-3", status: 500 })]);
    expect(result.successes).toHaveLength(9);
    expect((await call("/v1/traces/trace")).observations).toHaveLength(6);
    expect((await call("/v1/scores?traceId=trace")).scores).toHaveLength(2);
  });

  it("rejects foreign trace, observation and score IDs independently of valid siblings", async () => {
    const { db, ingest, call } = fixture();
    db.raw.exec("INSERT INTO projects (id,name) VALUES ('other','other')");
    expect((await ingest(fullBatch)).errors).toEqual([]);
    const local = { ...trace, id: "local", body: { id: "mine" } };
    const foreignSpan = { ...spans[0], body: { ...spans[0].body, traceId: "mine" } };
    const foreignScore = { ...ground, body: { ...ground.body, traceId: "mine", value: 0 } };
    const linked = { id: "linked", type: "score-create", body: { ...quality.body, id: "linked", traceId: "mine", observationId: "s0" } };
    const valid = { ...quality, body: { ...quality.body, id: "new", traceId: "mine" } };
    const conflicts = [trace, foreignSpan, foreignScore, linked, constraint];
    const result = await ingest([local, ...conflicts, valid], "other");
    expect(result.errors).toHaveLength(conflicts.length);
    for (const { id } of conflicts) expect(result.errors).toContainEqual(expect.objectContaining({ id, status: 409 }));
    expect(result.successes).toHaveLength(2);
    expect((await call("/v1/traces/trace")).observations).toHaveLength(7);
    expect((await call("/v1/scores?traceId=trace")).scores).toContainEqual(expect.objectContaining(ground.body));
    const other = await call("/v1/scores", undefined, "other");
    expect(other.scores).toEqual([expect.objectContaining(valid.body)]);
  });
});
