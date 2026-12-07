import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { LineChart, OTHER_COLOR, SERIES_COLORS, type Series } from "../components/LineChart";
import { PageState, buttonStyle, card, fmtMs, fmtTime, fmtUsd, inputStyle, metricLabel, sectionTitle } from "../components/format";
import {
  createDashboard, deleteDashboard, getDashboard, getDashboards, runMetricsQuery, updateDashboard,
  type Dashboard, type MetricsQuery, type MetricsV2Row, type MetricsView, type Widget,
} from "../lib/api";

/** Kept in step with apps/worker/src/metrics-v2.ts. */
export const VIEW_FIELDS: Record<MetricsView, { dims: string[]; measures: string[] }> = {
  observations: {
    dims: ["environment", "type", "name", "level", "version", "tags", "release", "traceName", "providedModelName", "promptName", "promptVersion", "isRootObservation", "startTimeMonth"],
    measures: ["count", "latency", "streamingLatency", "inputTokens", "outputTokens", "totalTokens", "outputTokensPerSecond", "tokensPerSecond", "inputCost", "outputCost", "totalCost", "timeToFirstToken", "countScores"],
  },
  "scores-numeric": {
    dims: ["environment", "name", "source", "dataType", "configId", "timestampMonth", "timestampDay", "value", "traceName", "tags", "traceRelease", "traceVersion", "observationName"],
    measures: ["count", "value"],
  },
  "scores-boolean": {
    dims: ["environment", "name", "source", "configId", "booleanValue", "timestampMonth", "timestampDay", "traceName", "tags", "observationName"],
    measures: ["count", "value"],
  },
  "scores-categorical": {
    dims: ["environment", "name", "source", "configId", "stringValue", "timestampMonth", "timestampDay", "traceName", "tags", "observationName"],
    measures: ["count"],
  },
};
export const AGGREGATIONS = ["count", "sum", "avg", "min", "max", "p50", "p75", "p90", "p95", "p99"];
const RANGES = [{ label: "Last 24 hours", hours: 24 }, { label: "Last 7 days", hours: 168 }, { label: "Last 30 days", hours: 720 }];

export function fmtMeasure(measure: string, v: unknown): string {
  if (typeof v !== "number") return v === null || v === undefined ? "-" : String(v);
  if (/Cost$/.test(measure)) return fmtUsd(v);
  if (/atency$|timeToFirstToken/.test(measure)) return fmtMs(v);
  return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

const dimLabel = (v: unknown) => (v === null || v === undefined ? "(none)" : Array.isArray(v) ? v.join(", ") || "(none)" : String(v));

export function DashboardsPage() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["dashboards"], queryFn: getDashboards });
  const [name, setName] = useState("");
  const create = useMutation({
    mutationFn: () => createDashboard({ name, widgets: STARTER }),
    onSuccess: (d) => { qc.invalidateQueries({ queryKey: ["dashboards"] }); window.location.hash = `#dashboard/${d.id}`; },
  });
  return (
    <Layout current="#dashboards">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 16 }}>Dashboards</h1>
      <form style={{ display: "flex", gap: 8, marginBottom: 16 }} onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}>
        <input aria-label="Dashboard name" placeholder="New dashboard name" value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
        <button type="submit" style={buttonStyle} disabled={!name.trim() || create.isPending}>Create</button>
        {create.error && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(create.error)}</span>}
      </form>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<Dashboard & Record<string, unknown>>
          columns={[
            { key: "name", label: "Name", render: (r) => <a href={`#dashboard/${r.id}`} style={{ color: "#2563eb", fontWeight: 600 }}>{r.name}</a> },
            { key: "widgets", label: "Widgets", render: (r) => r.widgets.length },
            { key: "updatedAt", label: "Updated", render: (r) => fmtTime(r.updatedAt) },
          ]}
          rows={data.dashboards as (Dashboard & Record<string, unknown>)[]}
          emptyMessage="No dashboards yet. New dashboards start with cost, traces and latency widgets."
        />
      )}
    </Layout>
  );
}

/** Widgets a new dashboard starts with. */
const STARTER: Widget[] = [
  { title: "Total cost", chartType: "number", query: { view: "observations", metrics: [{ measure: "totalCost", aggregation: "sum" }] } },
  { title: "Cost by model", chartType: "line", query: { view: "observations", dimensions: [{ field: "providedModelName" }], metrics: [{ measure: "totalCost", aggregation: "sum" }], timeDimension: { granularity: "day" } } },
  { title: "p95 latency by observation name", chartType: "bar", query: { view: "observations", dimensions: [{ field: "name" }], metrics: [{ measure: "latency", aggregation: "p95" }] } },
  { title: "Errors per level", chartType: "table", query: { view: "observations", dimensions: [{ field: "level" }], metrics: [{ measure: "count", aggregation: "count" }] } },
];

export function DashboardDetailPage({ id }: { id: string }) {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["dashboard", id], queryFn: () => getDashboard(id) });
  const [hours, setHours] = useState(168);
  const [editing, setEditing] = useState(false);
  const save = useMutation({
    mutationFn: (widgets: Widget[]) => updateDashboard(id, { widgets }),
    onSuccess: (d) => qc.setQueryData(["dashboard", id], d),
  });
  const remove = useMutation({
    mutationFn: () => deleteDashboard(id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["dashboards"] }); window.location.hash = "#dashboards"; },
  });
  // Rounded to the minute so every widget shares one cache key per range.
  const to = new Date(Math.ceil(Date.now() / 60e3) * 60e3);
  const range = { fromTimestamp: new Date(to.getTime() - hours * 3600e3).toISOString(), toTimestamp: to.toISOString() };
  return (
    <Layout current="#dashboards">
      <a href="#dashboards" style={{ color: "#2563eb", fontSize: 13 }}>← Dashboards</a>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "8px 0 16px", flexWrap: "wrap" }}>
            <h1 style={{ fontSize: 22, fontWeight: 700, marginRight: "auto" }}>{data.name}</h1>
            <select aria-label="Time range" value={hours} onChange={(e) => setHours(Number(e.target.value))} style={inputStyle}>
              {RANGES.map((r) => <option key={r.hours} value={r.hours}>{r.label}</option>)}
            </select>
            <button type="button" style={buttonStyle} onClick={() => setEditing(!editing)}>{editing ? "Done" : "Edit widgets"}</button>
            {editing && (
              <button type="button" style={{ ...buttonStyle, background: "#dc2626" }} onClick={() => { if (window.confirm(`Delete dashboard "${data.name}"?`)) remove.mutate(); }}>
                Delete dashboard
              </button>
            )}
          </div>
          {save.error && <div style={{ color: "#dc2626", fontSize: 13, marginBottom: 8 }}>{String(save.error)}</div>}
          {editing && <WidgetBuilder onAdd={(w) => save.mutate([...data.widgets, w])} pending={save.isPending} />}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(460px, 1fr))", gap: 12 }}>
            {data.widgets.map((w, i) => (
              <div key={w.id ?? i} style={card}>
                {editing && (
                  <div style={{ display: "flex", gap: 6, justifyContent: "flex-end", marginBottom: 4 }}>
                    <button type="button" aria-label={`Move ${w.title} earlier`} disabled={i === 0} style={smallBtn}
                      onClick={() => { const ws = [...data.widgets]; [ws[i - 1], ws[i]] = [ws[i]!, ws[i - 1]!]; save.mutate(ws); }}>↑</button>
                    <button type="button" aria-label={`Remove ${w.title}`} style={smallBtn}
                      onClick={() => save.mutate(data.widgets.filter((_, j) => j !== i))}>Remove</button>
                  </div>
                )}
                <WidgetView widget={w} range={range} />
              </div>
            ))}
          </div>
          {data.widgets.length === 0 && <p style={{ color: "#6b7280" }}>No widgets. Click “Edit widgets” to add one.</p>}
        </>
      )}
    </Layout>
  );
}

const smallBtn = { ...buttonStyle, padding: "2px 8px", fontSize: 12, background: "#fff", color: "#374151", border: "1px solid #d1d5db" };

export function WidgetView({ widget, range }: { widget: Widget; range: { fromTimestamp: string; toTimestamp: string } }) {
  const { data, isLoading, error } = useQuery({
    queryKey: ["metrics", widget.query, range],
    queryFn: () => runMetricsQuery({ ...widget.query, ...range, config: { row_limit: 1000, ...widget.query.config } }),
  });
  const m = widget.query.metrics[0]!;
  const key = `${m.aggregation}_${m.measure}`;
  const dim = widget.query.dimensions?.[0]?.field;
  const fmt = (v: unknown) => fmtMeasure(m.measure, v);
  if (isLoading || error || !data) {
    return (<><div style={{ fontSize: 14, fontWeight: 600 }}>{widget.title}</div><PageState isLoading={isLoading} error={error} /></>);
  }
  const rows = data.data;
  if (widget.chartType === "number") {
    return (
      <div>
        <div style={{ fontSize: 14, fontWeight: 600, color: "#191919" }}>{widget.title}</div>
        <div style={{ fontSize: 36, fontWeight: 700, marginTop: 8 }}>{fmt(rows[0]?.[key] ?? null)}</div>
        <div style={{ fontSize: 12, color: "#6b7280" }}>{m.aggregation}({m.measure}) · {widget.query.view}</div>
      </div>
    );
  }
  if (widget.chartType === "line") return <TimeSeries title={widget.title} rows={rows} valueKey={key} dim={dim} format={(v) => fmt(v)} />;
  if (widget.chartType === "bar") return <Bars title={widget.title} rows={rows} valueKey={key} dim={dim} format={fmt} />;
  const cols = [...(widget.query.dimensions ?? []).map((d) => d.field), ...(widget.query.timeDimension ? ["time_dimension"] : []), ...widget.query.metrics.map((x) => `${x.aggregation}_${x.measure}`)];
  return (
    <div>
      <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{widget.title}</div>
      <DataTable<MetricsV2Row>
        columns={cols.map((c) => ({
          key: c, label: c === "time_dimension" || !(widget.query.dimensions ?? []).some((d) => d.field === c) ? metricLabel(c) : c,
          render: (r: MetricsV2Row) => (c === "time_dimension" ? fmtTime(String(r[c])) : c.includes("_") && !(widget.query.dimensions ?? []).some((d) => d.field === c) ? fmtMeasure(c.split("_").slice(1).join("_"), r[c]) : dimLabel(r[c])),
        }))}
        rows={rows}
        emptyMessage="No data in this range."
      />
    </div>
  );
}

function TimeSeries({ title, rows, valueKey, dim, format }: { title: string; rows: MetricsV2Row[]; valueKey: string; dim?: string; format: (v: number) => string }) {
  const times = [...new Set(rows.map((r) => String(r.time_dimension)))].sort();
  const daily = times.every((t) => t.endsWith("T00:00:00.000Z"));
  const xs = times.map((t) => (daily ? t.slice(0, 10) : `${t.slice(0, 10)} ${t.slice(11, 16)}`));
  const groups = new Map<string, Map<string, number | null>>();
  for (const r of rows) {
    const g = dim ? dimLabel(r[dim]) : title;
    if (!groups.has(g)) groups.set(g, new Map());
    const v = r[valueKey];
    groups.get(g)!.set(String(r.time_dimension), typeof v === "number" ? v : null);
  }
  // Fixed colour order by total; past eight series fold into "Other".
  const ranked = [...groups.entries()].map(([k, vals]) => ({ k, vals, total: [...vals.values()].reduce<number>((a, b) => a + (b ?? 0), 0) }))
    .sort((a, b) => b.total - a.total);
  const top = ranked.slice(0, ranked.length > 8 ? 7 : 8);
  const rest = ranked.slice(top.length);
  const series: Series[] = top.map(({ k, vals }, i) => ({ key: k, color: SERIES_COLORS[i]!, values: times.map((t) => vals.get(t) ?? (dim ? null : 0)) }));
  if (rest.length) {
    series.push({ key: "Other", color: OTHER_COLOR, values: times.map((t) => rest.reduce<number | null>((a, { vals }) => (vals.get(t) == null ? a : (a ?? 0) + vals.get(t)!), null)) });
  }
  if (times.length === 0) return (<><div style={{ fontSize: 14, fontWeight: 600 }}>{title}</div><p style={{ color: "#6b7280", fontSize: 13 }}>No data in this range.</p></>);
  return <LineChart title={title} xs={xs} series={series} format={format} />;
}

function Bars({ title, rows, valueKey, dim, format }: { title: string; rows: MetricsV2Row[]; valueKey: string; dim?: string; format: (v: unknown) => string }) {
  const items = rows.map((r) => ({ label: dim ? dimLabel(r[dim]) : title, v: typeof r[valueKey] === "number" ? (r[valueKey] as number) : 0 })).slice(0, 15);
  const max = Math.max(0, ...items.map((i) => i.v)) || 1;
  return (
    <figure style={{ margin: 0 }}>
      <figcaption style={{ fontSize: 14, fontWeight: 600, color: "#191919", marginBottom: 8 }}>{title}</figcaption>
      {items.length === 0 && <p style={{ color: "#6b7280", fontSize: 13 }}>No data in this range.</p>}
      <div role="list" style={{ display: "grid", gridTemplateColumns: "minmax(80px, 30%) 1fr", gap: "2px 8px", alignItems: "center" }}>
        {items.map((it) => (
          <div key={it.label} role="listitem" style={{ display: "contents" }} title={`${it.label}: ${format(it.v)}`}>
            <span style={{ fontSize: 12, color: "#374151", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.label}</span>
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ height: 14, width: `${(it.v / max) * 85}%`, minWidth: it.v > 0 ? 2 : 0, background: SERIES_COLORS[0], borderRadius: "0 4px 4px 0" }} />
              <span style={{ fontSize: 12, color: "#191919", whiteSpace: "nowrap" }}>{format(it.v)}</span>
            </span>
          </div>
        ))}
      </div>
    </figure>
  );
}

function WidgetBuilder({ onAdd, pending }: { onAdd: (w: Widget) => void; pending: boolean }) {
  const [title, setTitle] = useState("");
  const [chartType, setChartType] = useState<Widget["chartType"]>("line");
  const [view, setView] = useState<MetricsView>("observations");
  const [measure, setMeasure] = useState("count");
  const [aggregation, setAggregation] = useState("count");
  const [dimension, setDimension] = useState("");
  const [granularity, setGranularity] = useState("auto");
  const [filter, setFilter] = useState({ column: "", value: "" });
  const fields = VIEW_FIELDS[view];
  const query: MetricsQuery = {
    view,
    dimensions: dimension ? [{ field: dimension }] : [],
    metrics: [{ measure, aggregation }],
    filters: filter.column && filter.value ? [{ column: filter.column, operator: "=", value: filter.value, type: "string" }] : [],
    timeDimension: chartType === "line" ? { granularity } : null,
  };
  const sel = (label: string, value: string, set: (v: string) => void, opts: string[]) => (
    <label style={{ display: "flex", flexDirection: "column", fontSize: 12, color: "#6b7280", gap: 2 }}>
      {label}
      <select aria-label={label} value={value} onChange={(e) => set(e.target.value)} style={inputStyle}>
        {opts.map((o) => <option key={o} value={o}>{o || "(none)"}</option>)}
      </select>
    </label>
  );
  return (
    <form style={{ ...card, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginBottom: 12 }}
      onSubmit={(e) => { e.preventDefault(); onAdd({ title: title.trim() || `${aggregation}(${measure})${dimension ? ` by ${dimension}` : ""}`, chartType, query }); setTitle(""); }}>
      <div style={{ ...sectionTitle, width: "100%" }}>Add widget</div>
      <label style={{ display: "flex", flexDirection: "column", fontSize: 12, color: "#6b7280", gap: 2 }}>
        Title
        <input aria-label="Widget title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="optional" style={inputStyle} />
      </label>
      {sel("Chart", chartType, (v) => setChartType(v as Widget["chartType"]), ["line", "bar", "number", "table"])}
      {sel("View", view, (v) => { setView(v as MetricsView); setMeasure("count"); setAggregation("count"); setDimension(""); }, Object.keys(VIEW_FIELDS))}
      {sel("Measure", measure, (v) => { setMeasure(v); if (v !== "count" && aggregation === "count") setAggregation("sum"); }, fields.measures)}
      {sel("Aggregation", aggregation, setAggregation, AGGREGATIONS)}
      {chartType !== "number" && sel("Group by", dimension, setDimension, ["", ...fields.dims])}
      {chartType === "line" && sel("Granularity", granularity, setGranularity, ["auto", "minute", "hour", "day", "week", "month"])}
      {sel("Filter on", filter.column, (v) => setFilter({ ...filter, column: v }), ["", ...fields.dims])}
      {filter.column && (
        <label style={{ display: "flex", flexDirection: "column", fontSize: 12, color: "#6b7280", gap: 2 }}>
          equals
          <input aria-label="Filter value" value={filter.value} onChange={(e) => setFilter({ ...filter, value: e.target.value })} style={inputStyle} />
        </label>
      )}
      <button type="submit" style={buttonStyle} disabled={pending}>Add</button>
    </form>
  );
}
