import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { LineChart, OTHER_COLOR, SERIES_COLORS, type Series } from "../components/LineChart";
import { PageState, card, fmtInt, fmtMs, fmtUsd, inputStyle } from "../components/format";
import { getDailyMetrics, type MetricsRow } from "../lib/api";

const RANGES = [
  { label: "24 hours", days: 1 },
  { label: "7 days", days: 7 },
  { label: "30 days", days: 30 },
  { label: "90 days", days: 90 },
];

const MAX_SERIES = SERIES_COLORS.length;

function dateRange(days: number): string[] {
  const out: string[] = [];
  const today = new Date();
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * Model → color by alphabetical order of model name, so a model keeps its color
 * across ranges. Beyond 8 models the lowest-volume ones fold into "Other".
 */
function assignSeries(rows: MetricsRow[]): { keyOf: (model: string) => string; colors: Map<string, string> } {
  const volume = new Map<string, number>();
  for (const r of rows) volume.set(r.model, (volume.get(r.model) ?? 0) + r.count);
  let models = [...volume.keys()];
  let folded = new Set<string>();
  if (models.length > MAX_SERIES) {
    const keep = new Set([...models].sort((a, b) => volume.get(b)! - volume.get(a)!).slice(0, MAX_SERIES - 1));
    folded = new Set(models.filter((m) => !keep.has(m)));
    models = [...keep];
  }
  models.sort();
  const colors = new Map<string, string>(models.map((m, i) => [m, SERIES_COLORS[i]!]));
  if (folded.size) colors.set("Other", OTHER_COLOR);
  return { keyOf: (m) => (folded.has(m) ? "Other" : m), colors };
}

function buildSeries(
  rows: MetricsRow[],
  xs: string[],
  assign: ReturnType<typeof assignSeries>,
  pickValue: (r: MetricsRow) => number | null,
  combine: "sum" | "max",
  zeroFill: boolean,
): Series[] {
  const idx = new Map(xs.map((d, i) => [d, i]));
  const out = new Map<string, Array<number | null>>();
  for (const key of assign.colors.keys()) out.set(key, xs.map(() => (zeroFill ? 0 : null)));
  for (const r of rows) {
    const i = idx.get(r.date);
    const v = pickValue(r);
    if (i === undefined || v === null) continue;
    const arr = out.get(assign.keyOf(r.model))!;
    const prev = arr[i] ?? null;
    arr[i] = prev === null ? v : combine === "sum" ? prev + v : Math.max(prev, v);
  }
  return [...out.entries()].map(([key, values]) => ({ key, values, color: assign.colors.get(key)! }));
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ ...card, flex: 1, minWidth: 150 }}>
      <div style={{ fontSize: 12, color: "#666" }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: "#191919", marginTop: 4 }}>{value}</div>
    </div>
  );
}

export function MetricsPage() {
  const [days, setDays] = useState(7);
  const [view, setView] = useState<"charts" | "table">("charts");
  const xs = useMemo(() => dateRange(days), [days]);
  const since = `${xs[0]}T00:00:00.000Z`;

  const { data, isLoading, error } = useQuery({
    queryKey: ["metrics", since],
    queryFn: () => getDailyMetrics({ since }),
  });
  const rows = data?.rows ?? [];
  const assign = useMemo(() => assignSeries(rows), [rows]);

  const totals = rows.reduce(
    (a, r) => ({
      count: a.count + r.count,
      errors: a.errors + r.errorCount,
      tokens: a.tokens + r.tokensIn + r.tokensOut,
      cost: a.cost + r.costUsd,
    }),
    { count: 0, errors: 0, tokens: 0, cost: 0 },
  );

  return (
    <Layout current="#metrics">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 16 }}>Metrics</h1>
      <div style={{ display: "flex", gap: 8, marginBottom: 16, alignItems: "center" }}>
        <select aria-label="Time range" value={days} onChange={(e) => setDays(Number(e.target.value))} style={inputStyle}>
          {RANGES.map((r) => <option key={r.days} value={r.days}>{r.label}</option>)}
        </select>
        <div role="group" aria-label="View" style={{ display: "flex" }}>
          {(["charts", "table"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => setView(v)}
              style={{ ...inputStyle, cursor: "pointer", background: view === v ? "#e5e7eb" : "#fff", fontWeight: view === v ? 600 : 400 }}
            >
              {v === "charts" ? "Charts" : "Table"}
            </button>
          ))}
        </div>
        <span style={{ fontSize: 12, color: "#6b7280" }}>Generations only, UTC days.</span>
      </div>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <>
          <div style={{ display: "flex", gap: 12, flexWrap: "wrap", marginBottom: 16 }}>
            <Stat label="Generations" value={fmtInt(totals.count)} />
            <Stat label="Tokens" value={fmtInt(totals.tokens)} />
            <Stat label="Cost" value={totals.cost ? `$${totals.cost.toFixed(2)}` : "-"} />
            <Stat label="Generation error rate" value={totals.count ? `${((totals.errors / totals.count) * 100).toFixed(1)}%` : "-"} />
          </div>
          {rows.length === 0 ? (
            <div style={{ ...card, color: "#9ca3af", textAlign: "center", padding: 40 }}>No generations in this range.</div>
          ) : view === "charts" ? (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(480px, 1fr))", gap: 16 }}>
              <div style={card}>
                <LineChart title="Cost (USD)" xs={xs} format={(v) => `$${v < 1 ? v.toFixed(3) : v.toFixed(2)}`}
                  series={buildSeries(rows, xs, assign, (r) => r.costUsd, "sum", true)} />
              </div>
              <div style={card}>
                <LineChart title="Tokens (input + output)" xs={xs} format={(v) => fmtInt(v)}
                  series={buildSeries(rows, xs, assign, (r) => r.tokensIn + r.tokensOut, "sum", true)} />
              </div>
              <div style={card}>
                <LineChart title="Generations" xs={xs} format={(v) => fmtInt(v)}
                  series={buildSeries(rows, xs, assign, (r) => r.count, "sum", true)} />
              </div>
              <div style={card}>
                <LineChart title="Latency p95" xs={xs} format={(v) => fmtMs(v)}
                  series={buildSeries(rows, xs, assign, (r) => r.latencyMs.p95, "max", false)} />
              </div>
            </div>
          ) : (
            <div style={{ ...card, padding: 0, overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                <thead>
                  <tr>
                    {["Date", "Model", "Generations", "Errors", "Tokens in", "Tokens out", "Cost", "Latency avg", "p50", "p95"].map((h) => (
                      <th key={h} scope="col" style={{ textAlign: "left", padding: "8px 12px", borderBottom: "2px solid #e5e7eb", color: "#6b7280", fontSize: 12 }}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`${r.date}|${r.model}`} style={{ borderBottom: "1px solid #f3f4f6" }}>
                      <td style={{ padding: "6px 12px" }}>{r.date}</td>
                      <td style={{ padding: "6px 12px" }}>{r.model}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtInt(r.count)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtInt(r.errorCount)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtInt(r.tokensIn)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtInt(r.tokensOut)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtUsd(r.costUsd)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtMs(r.latencyMs.avg)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtMs(r.latencyMs.p50)}</td>
                      <td style={{ padding: "6px 12px" }}>{fmtMs(r.latencyMs.p95)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Layout>
  );
}
