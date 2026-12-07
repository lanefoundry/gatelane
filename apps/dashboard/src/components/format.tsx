import type { CSSProperties, ReactNode } from "react";

export const card: CSSProperties = {
  background: "#fff",
  border: "1px solid #e5e7eb",
  borderRadius: 8,
  padding: 16,
};

export const sectionTitle: CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: "#6b7280",
  textTransform: "uppercase",
  letterSpacing: 0.5,
  marginBottom: 8,
};

export const inputStyle: CSSProperties = {
  padding: "6px 10px",
  fontSize: 13,
  border: "1px solid #d1d5db",
  borderRadius: 6,
  background: "#fff",
};

export const buttonStyle: CSSProperties = {
  padding: "6px 14px",
  fontSize: 13,
  fontWeight: 600,
  border: "1px solid #2563eb",
  borderRadius: 6,
  background: "#2563eb",
  color: "#fff",
  cursor: "pointer",
};

export function fmtMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "-";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/** The one cost formatter: sub-cent values keep 5 decimals so they never read as $0.00. */
export function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return "-";
  if (v > 0 && v < 0.000005) return "<$0.00001";
  if (v < 0.01) return `$${v.toFixed(5)}`;
  return `$${v.toFixed(4)}`;
}

/**
 * Trace latency, defined like the API's trace list `latencyMs`:
 * latest observation end minus earliest observation start; null when nothing has ended.
 */
export function traceLatencyMs(obs: ReadonlyArray<{ startTime: string; endTime: string | null }>): number | null {
  let start = Infinity;
  let end = -Infinity;
  for (const o of obs) {
    const s = Date.parse(o.startTime);
    if (s < start) start = s;
    if (o.endTime) {
      const e = Date.parse(o.endTime);
      if (e > end) end = e;
    }
  }
  return Number.isFinite(start) && Number.isFinite(end) ? end - start : null;
}

/** Column header for a metrics query result key such as `count_count` or `p95_latency`. */
export function metricLabel(key: string): string {
  if (key === "time_dimension") return "Time";
  const i = key.indexOf("_");
  if (i < 0) return key;
  const agg = key.slice(0, i);
  const words = key.slice(i + 1).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
  if (agg === "count") return words === "count" ? "Count" : `Count of ${words}`;
  return `${agg.charAt(0).toUpperCase()}${agg.slice(1)} ${words}`;
}

/** Error text without a doubled "Error:" prefix. */
export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function fmtInt(v: number | null | undefined): string {
  if (v === null || v === undefined) return "-";
  return Math.round(v).toLocaleString("en-US");
}

/** Score values: trim float noise (0.8999999 → 0.9), keep strings as-is. */
export function fmtScore(v: number | string | null): string {
  if (typeof v === "number") return String(Math.round(v * 10_000) / 10_000);
  return String(v ?? "");
}

export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function shortId(id: string, n = 10): string {
  return id.length > n ? `${id.slice(0, n)}…` : id;
}

/** One-line preview of an arbitrary payload for list views. */
export function preview(v: unknown, max = 80): string {
  if (v === null || v === undefined) return "";
  let s: string;
  if (typeof v === "string") s = v;
  else if (Array.isArray(v) && v.length > 0 && typeof v[v.length - 1] === "object" && v[v.length - 1] && "content" in (v[v.length - 1] as object)) {
    s = String((v[v.length - 1] as { content: unknown }).content ?? "");
  } else s = JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Chat-style rendering when the payload is a message list; JSON otherwise. */
export function Payload({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <div style={{ color: "#9ca3af", fontSize: 13 }}>(empty)</div>;
  if (Array.isArray(value) && value.every((m) => m && typeof m === "object" && "role" in m)) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {(value as Array<{ role: string; content?: unknown }>).map((m, i) => (
          <div key={i} style={{ border: "1px solid #e5e7eb", borderRadius: 6, overflow: "hidden" }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: "#6b7280", background: "#f3f4f6", padding: "4px 8px" }}>
              {m.role}
            </div>
            <Pre>{typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? m, null, 2)}</Pre>
          </div>
        ))}
      </div>
    );
  }
  return <Pre>{typeof value === "string" ? value : JSON.stringify(value, null, 2)}</Pre>;
}

export function Pre({ children }: { children: ReactNode }) {
  return (
    <pre style={{
      margin: 0, padding: 8, fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap",
      wordBreak: "break-word", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      maxHeight: 360, overflow: "auto", background: "#fff",
    }}>
      {children}
    </pre>
  );
}

export function Pill({ children, tone = "gray" }: { children: ReactNode; tone?: "gray" | "blue" | "red" | "amber" }) {
  const tones = {
    gray: { bg: "#f3f4f6", fg: "#374151" },
    blue: { bg: "#dbeafe", fg: "#1e40af" },
    red: { bg: "#fee2e2", fg: "#991b1b" },
    amber: { bg: "#fef3c7", fg: "#92400e" },
  }[tone];
  return (
    <span style={{
      display: "inline-block", padding: "1px 8px", borderRadius: 999, fontSize: 11, fontWeight: 600,
      background: tones.bg, color: tones.fg, marginRight: 4,
    }}>
      {children}
    </span>
  );
}

export function PageState({ isLoading, error }: { isLoading: boolean; error: unknown }) {
  if (isLoading) return <p style={{ color: "#6b7280" }}>Loading...</p>;
  if (error) {
    const msg = errorMessage(error);
    return (
      <p style={{ color: "#dc2626" }}>
        Error: {msg}
        {msg.includes("401") && " — set the API token in the sidebar."}
      </p>
    );
  }
  return null;
}
