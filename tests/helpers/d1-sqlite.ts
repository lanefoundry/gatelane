/**
 * Minimal D1Database fake on node:sqlite. Runs the worker's real migrations
 * so tests exercise the actual schema and SQL.
 */
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncT } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Vite 5 cannot resolve the `node:sqlite` builtin through its import pipeline; load it at runtime.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
type DatabaseSync = DatabaseSyncT;

type Bindable = string | number | bigint | null | Uint8Array;

function toBindable(v: unknown): Bindable {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" || typeof v === "number" || typeof v === "bigint" || v instanceof Uint8Array) return v;
  return JSON.stringify(v);
}

/** Options for createD1. `jitterMs` delays each statement by up to that many ms, so concurrent requests interleave like on D1. */
export interface D1Options { jitterMs?: number }

const pause = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, Math.random() * ms)) : Promise.resolve());

class Stmt {
  constructor(private db: DatabaseSync, private sql: string, private params: Bindable[] = [], private jitterMs = 0) {}
  bind(...values: unknown[]) {
    return new Stmt(this.db, this.sql, values.map(toBindable), this.jitterMs);
  }
  async first<T>(col?: string): Promise<T | null> {
    await pause(this.jitterMs);
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (col ? row[col] : { ...row }) as T;
  }
  async all<T>() {
    await pause(this.jitterMs);
    const rows = this.db.prepare(this.sql).all(...this.params) as Record<string, unknown>[];
    return { results: rows.map((r) => ({ ...r })) as T[], success: true, meta: {} };
  }
  executeBatchItem() {
    const stmt = this.db.prepare(this.sql);
    if (/^\s*SELECT/i.test(this.sql)) return { results: stmt.all(...this.params), success: true, meta: {} };
    const r = stmt.run(...this.params);
    return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
  async run() {
    await pause(this.jitterMs);
    const r = this.db.prepare(this.sql).run(...this.params);
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
  }
}

export function createD1(migrationsDir: string, opts: D1Options = {}) {
  const db = new DatabaseSync(":memory:");
  for (const f of readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, f), "utf8"));
  }
  return {
    raw: db,
    prepare: (sql: string) => new Stmt(db, sql, [], opts.jitterMs ?? 0),
    batch: async (stmts: Stmt[]) => {
      await pause(opts.jitterMs ?? 0);
      db.exec("BEGIN");
      try {
        const results = stmts.map((s) => s.executeBatchItem());
        db.exec("COMMIT");
        return results;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 0, duration: 0 };
    },
  };
}
