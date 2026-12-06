import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Vite 5 cannot resolve the `node:sqlite` builtin through its import pipeline; load it at runtime.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const DIR = join(__dirname, "../../apps/worker/migrations");

describe("migration 0017 (project resources)", () => {
  it("keeps existing rows in the default project and children linked to their parents", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    const files = readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
    const at = files.findIndex((f) => f.startsWith("0017_"));
    for (const f of files.slice(0, at)) db.exec(readFileSync(join(DIR, f), "utf8"));

    db.exec(`
      INSERT INTO prompts (id, name, version, type, prompt) VALUES ('p1', 'greet', 1, 'text', '"hi"');
      INSERT INTO prompt_labels (name, label, version) VALUES ('greet', 'production', 1);
      INSERT INTO prompt_tags (name, tags) VALUES ('greet', '["a"]');
      INSERT INTO prompt_protected_labels (label) VALUES ('production');
      INSERT INTO eval_datasets (id, name) VALUES ('d1', 'golden');
      INSERT INTO eval_dataset_items (id, dataset_id, input) VALUES ('i1', 'd1', '"q"');
      INSERT INTO score_configs (id, name, data_type) VALUES ('c1', 'quality', 'NUMERIC');
      INSERT INTO annotation_queues (id, name, score_config_ids) VALUES ('q1', 'review', '["c1"]');
      INSERT INTO annotation_queue_items (id, queue_id, object_type, object_id) VALUES ('qi1', 'q1', 'TRACE', 't1');
      INSERT INTO evaluators (id, name, prompt, score_name, target, reply_format) VALUES ('e1', 'judge', 'Rate {{output}}', 'judge', 'observation', 'json');
      INSERT INTO llm_connections (id, provider, adapter, secret_enc, display_secret) VALUES ('l1', 'my-openai', 'openai', 'x', '...1234');
      INSERT INTO model_prices (id, model_pattern, input_per_million, output_per_million) VALUES ('m1', '^m$', 1, 1);
    `);
    // Foreign keys stay on (as on D1): the rebuild must never orphan a child row.
    db.exec(readFileSync(join(DIR, files[at]!), "utf8"));
    for (const f of files.slice(at + 1)) db.exec(readFileSync(join(DIR, f), "utf8"));

    const one = (sql: string) => db.prepare(sql).get() as Record<string, unknown>;
    for (const t of ["prompts", "prompt_labels", "prompt_tags", "prompt_protected_labels", "eval_datasets", "score_configs", "annotation_queues", "evaluators", "llm_connections"]) {
      expect(one(`SELECT COUNT(*) AS n, MIN(project_id) AS p FROM ${t}`), t).toEqual({ n: 1, p: "default" });
    }
    expect(one("SELECT target, reply_format FROM evaluators")).toEqual({ target: "observation", reply_format: "json" });
    expect(one("SELECT project_id FROM model_prices").project_id).toBeNull();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(one("SELECT COUNT(*) AS n FROM eval_dataset_items i JOIN eval_datasets d ON d.id = i.dataset_id").n).toBe(1);
    expect(one("SELECT COUNT(*) AS n FROM annotation_queue_items i JOIN annotation_queues q ON q.id = i.queue_id").n).toBe(1);
    // The children reference the rebuilt parents by their final names.
    expect(one("SELECT sql FROM sqlite_master WHERE name = 'eval_dataset_items'").sql).toContain("REFERENCES \"eval_datasets\"");
    expect(() => db.exec("INSERT INTO eval_dataset_items (id, dataset_id, input) VALUES ('i2', 'missing', '1')")).toThrow(/FOREIGN KEY/);
    // The same name may now exist in another project.
    db.exec("INSERT INTO projects (id, name) VALUES ('other', 'other')");
    db.exec("INSERT INTO prompts (id, project_id, name, version, type, prompt) VALUES ('p2', 'other', 'greet', 1, 'text', '\"yo\"')");
    db.exec("INSERT INTO eval_datasets (id, project_id, name) VALUES ('d2', 'other', 'golden')");
  });
});
