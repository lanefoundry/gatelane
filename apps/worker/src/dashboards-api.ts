/**
 * Custom dashboards (P9). A widget is a Metrics API v2 query (no time range;
 * the dashboard supplies it) plus how to draw it.
 *
 *   GET    /v1/dashboards
 *   POST   /v1/dashboards                 { name, description?, widgets? }
 *   GET    /v1/dashboards/:id
 *   PUT    /v1/dashboards/:id             { name?, description?, widgets? }
 *   DELETE /v1/dashboards/:id
 *
 * widget: { id?, title, chartType: "line" | "bar" | "number" | "table", query }
 */
import { Hono } from "hono";
import { projectOf, requireProject, type AppEnv } from "./auth.js";
import { ValidationError } from "./tracing-store.js";
import { parseQuery } from "./metrics-v2.js";

type Row = Record<string, unknown>;
const CHARTS = ["line", "bar", "number", "table"];
const MAX_WIDGETS = 40;

function checkWidgets(v: unknown): Row[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ValidationError("widgets must be an array");
  if (v.length > MAX_WIDGETS) throw new ValidationError(`at most ${MAX_WIDGETS} widgets`);
  return v.map((w, i) => {
    if (!w || typeof w !== "object") throw new ValidationError(`widgets[${i}] must be an object`);
    const x = w as Row;
    if (typeof x.title !== "string" || !x.title.trim()) throw new ValidationError(`widgets[${i}].title is required`);
    if (!CHARTS.includes(String(x.chartType))) throw new ValidationError(`widgets[${i}].chartType must be one of ${CHARTS.join(", ")}`);
    let query;
    try {
      query = parseQuery(x.query, false);
    } catch (e) {
      throw new ValidationError(`widgets[${i}].query: ${(e as Error).message}`);
    }
    if (x.chartType === "line" && !query.timeDimension) throw new ValidationError(`widgets[${i}]: a line chart needs a timeDimension`);
    const { fromTimestamp: _f, toTimestamp: _t, ...rest } = query;
    return { id: typeof x.id === "string" && x.id ? x.id : crypto.randomUUID(), title: x.title.trim(), chartType: x.chartType, query: rest };
  });
}

const toDashboard = (r: Row) => ({
  id: r.id, name: r.name, description: r.description, widgets: JSON.parse(String(r.widgets ?? "[]")) as Row[],
  createdAt: r.created_at, updatedAt: r.updated_at,
});

export const dashboardsApi = new Hono<AppEnv>();
dashboardsApi.use("/dashboards", requireProject);
dashboardsApi.use("/dashboards/*", requireProject);
dashboardsApi.onError((err, c) => {
  if (err instanceof ValidationError || err instanceof SyntaxError) return c.json({ error: err.message }, 400);
  throw err;
});

dashboardsApi.get("/dashboards", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM dashboards WHERE project_id = ? ORDER BY updated_at DESC").bind(projectOf(c)).all<Row>();
  return c.json({ dashboards: results.map(toDashboard) });
});

dashboardsApi.post("/dashboards", async (c) => {
  const b = await c.req.json<Row>();
  if (typeof b.name !== "string" || !b.name.trim()) throw new ValidationError("name is required");
  const id = crypto.randomUUID();
  await c.env.DB.prepare("INSERT INTO dashboards (id, name, description, widgets, project_id) VALUES (?, ?, ?, ?, ?)")
    .bind(id, b.name.trim(), typeof b.description === "string" ? b.description : "", JSON.stringify(checkWidgets(b.widgets)), projectOf(c)).run();
  return c.json(toDashboard((await c.env.DB.prepare("SELECT * FROM dashboards WHERE id = ?").bind(id).first<Row>())!), 201);
});

dashboardsApi.get("/dashboards/:id", async (c) => {
  const r = await c.env.DB.prepare("SELECT * FROM dashboards WHERE id = ? AND project_id = ?").bind(c.req.param("id"), projectOf(c)).first<Row>();
  return r ? c.json(toDashboard(r)) : c.json({ error: "dashboard not found" }, 404);
});

dashboardsApi.put("/dashboards/:id", async (c) => {
  const r = await c.env.DB.prepare("SELECT * FROM dashboards WHERE id = ? AND project_id = ?").bind(c.req.param("id"), projectOf(c)).first<Row>();
  if (!r) return c.json({ error: "dashboard not found" }, 404);
  const b = await c.req.json<Row>();
  if (b.name !== undefined && (typeof b.name !== "string" || !b.name.trim())) throw new ValidationError("name must be a non-empty string");
  await c.env.DB.prepare(
    "UPDATE dashboards SET name = ?, description = ?, widgets = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
  ).bind(
    typeof b.name === "string" ? b.name.trim() : r.name,
    typeof b.description === "string" ? b.description : r.description,
    b.widgets === undefined ? r.widgets : JSON.stringify(checkWidgets(b.widgets)),
    r.id,
  ).run();
  return c.json(toDashboard((await c.env.DB.prepare("SELECT * FROM dashboards WHERE id = ?").bind(r.id).first<Row>())!));
});

dashboardsApi.delete("/dashboards/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM dashboards WHERE id = ? AND project_id = ?").bind(c.req.param("id"), projectOf(c)).run();
  return c.body(null, 204);
});
