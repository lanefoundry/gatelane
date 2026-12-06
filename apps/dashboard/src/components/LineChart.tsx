import { useState } from "react";

/** Categorical slots in fixed order (validated reference palette, light mode). */
export const SERIES_COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"];
export const OTHER_COLOR = "#8c8c8c";

export interface Series {
  key: string;
  color: string;
  /** One value per x; null = no data (gap). */
  values: Array<number | null>;
}

const W = 640;
const H = 220;
const M = { top: 12, right: 96, bottom: 28, left: 56 };

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nice * exp;
}

const LABEL_GAP = 13;

/** Direct labels at each series' last point, nudged apart vertically so they never overlap. */
function endLabels(series: Series[], x: (i: number) => number, y: (v: number) => number) {
  const labels = series.flatMap((s) => {
    const last = s.values.reduce<number>((acc, v, i) => (v !== null ? i : acc), -1);
    return last < 0 ? [] : [{ key: s.key, x: x(last) + 8, y: y(s.values[last] as number) }];
  });
  labels.sort((a, b) => a.y - b.y);
  for (let i = 1; i < labels.length; i++) {
    const prev = labels[i - 1]!;
    if (labels[i]!.y - prev.y < LABEL_GAP) labels[i]!.y = prev.y + LABEL_GAP;
  }
  return labels;
}

export function LineChart({ title, xs, series, format }: {
  title: string;
  xs: string[];
  series: Series[];
  format: (v: number) => string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.values.filter((v): v is number => v !== null))));
  const x = (i: number) => M.left + (xs.length <= 1 ? plotW / 2 : (i / (xs.length - 1)) * plotW);
  const y = (v: number) => M.top + plotH - (v / max) * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((t) => t * max);
  const labelEvery = Math.max(1, Math.ceil(xs.length / 7));
  const directLabels = series.length <= 4;

  const path = (values: Array<number | null>) => {
    let d = "";
    let pen = false;
    values.forEach((v, i) => {
      if (v === null) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      pen = true;
    });
    return d;
  };

  // Hover: nearest x index from pointer position in viewBox units.
  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.ownerSVGElement!.getBoundingClientRect();
    const vx = ((e.clientX - rect.left) / rect.width) * W;
    const i = xs.length <= 1 ? 0 : Math.round(((vx - M.left) / plotW) * (xs.length - 1));
    setHover(Math.min(xs.length - 1, Math.max(0, i)));
  };

  const tooltipRows = hover === null ? [] : series
    .map((s) => ({ s, v: s.values[hover] ?? null }))
    .filter((r) => r.v !== null)
    .sort((a, b) => (b.v as number) - (a.v as number));

  return (
    <figure style={{ margin: 0, position: "relative" }}>
      <figcaption style={{ fontSize: 14, fontWeight: 600, color: "#191919", marginBottom: 4 }}>{title}</figcaption>
      {series.length >= 2 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, fontSize: 12, color: "#666", marginBottom: 4 }}>
          {series.map((s) => (
            <span key={s.key} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span aria-hidden style={{ width: 12, height: 2, background: s.color, display: "inline-block" }} />
              {s.key}
            </span>
          ))}
        </div>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label={title} style={{ display: "block", overflow: "visible" }}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={M.left} x2={M.left + plotW} y1={y(t)} y2={y(t)} stroke="#ececec" strokeWidth={1} />
            <text x={M.left - 8} y={y(t)} textAnchor="end" dominantBaseline="middle" fontSize={11} fill="#666">{format(t)}</text>
          </g>
        ))}
        {xs.map((d, i) => (i % labelEvery === 0 || i === xs.length - 1) && (
          <text key={d} x={x(i)} y={H - 8} textAnchor="middle" fontSize={11} fill="#666">{d.slice(5)}</text>
        ))}
        {hover !== null && (
          <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + plotH} stroke="#9c9c9c" strokeWidth={1} strokeDasharray="3 3" />
        )}
        {series.map((s) => (
          <g key={s.key}>
            <path d={path(s.values)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            {s.values.map((v, i) => {
              // Isolated points (no neighbour) would be invisible as a path: draw a marker.
              const lone = v !== null && (s.values[i - 1] ?? null) === null && (s.values[i + 1] ?? null) === null;
              const hovered = hover === i && v !== null;
              return (lone || hovered) ? (
                <circle key={i} cx={x(i)} cy={y(v as number)} r={4} fill={s.color} stroke="#fff" strokeWidth={2} />
              ) : null;
            })}
          </g>
        ))}
        {directLabels && endLabels(series, x, y).map((l) => (
          <text key={l.key} x={l.x} y={l.y} dominantBaseline="middle" fontSize={11} fill="#191919">
            {l.key.length > 14 ? `${l.key.slice(0, 13)}…` : l.key}
          </text>
        ))}
        <rect
          x={M.left} y={M.top} width={plotW} height={plotH} fill="transparent"
          onPointerMove={onMove} onPointerLeave={() => setHover(null)}
        />
      </svg>
      {hover !== null && tooltipRows.length > 0 && (
        <div role="tooltip" style={{
          position: "absolute", top: 40, pointerEvents: "none",
          left: `${(x(hover) / W) * 100}%`, transform: x(hover) > W / 2 ? "translateX(calc(-100% - 12px))" : "translateX(12px)",
          background: "#fff", border: "1px solid #e5e7eb", borderRadius: 6, padding: "6px 10px",
          fontSize: 12, boxShadow: "0 2px 8px rgba(0,0,0,0.08)", whiteSpace: "nowrap", color: "#191919",
        }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{xs[hover]}</div>
          {tooltipRows.map(({ s, v }) => (
            <div key={s.key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span aria-hidden style={{ width: 8, height: 8, borderRadius: 2, background: s.color }} />
              <span style={{ color: "#666" }}>{s.key}</span>
              <span style={{ marginLeft: "auto", paddingLeft: 12, fontWeight: 600 }}>{format(v as number)}</span>
            </div>
          ))}
        </div>
      )}
    </figure>
  );
}
