import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { ScoreForm, ScoreList } from "../components/ScoreForm";
import { TraceActions } from "../components/TraceActions";
import { PageState, Payload, Pill, card, fmtInt, fmtMs, fmtTime, fmtUsd, sectionTitle, traceLatencyMs } from "../components/format";
import { ApiError, getProject, getTrace, type Observation, type ObservationNode, type TraceDetail } from "../lib/api";

const TYPE_TONE: Record<string, "blue" | "amber" | "gray"> = {
  generation: "blue",
  tool: "amber",
};

/** Trace time range across all observations, for the timeline bars. */
function timeRange(obs: Observation[]): { start: number; span: number } {
  let start = Infinity;
  let end = -Infinity;
  for (const o of obs) {
    const s = Date.parse(o.startTime);
    const e = o.endTime ? Date.parse(o.endTime) : s;
    if (s < start) start = s;
    if (e > end) end = e;
  }
  if (!Number.isFinite(start)) return { start: 0, span: 1 };
  return { start, span: Math.max(end - start, 1) };
}

function TreeRow({ node, depth, selected, onSelect, range }: {
  node: ObservationNode;
  depth: number;
  selected: string | null;
  onSelect: (id: string) => void;
  range: { start: number; span: number };
}) {
  const s = Date.parse(node.startTime);
  const e = node.endTime ? Date.parse(node.endTime) : s;
  const left = ((s - range.start) / range.span) * 100;
  const width = Math.max(((e - s) / range.span) * 100, 0.8);
  const isSelected = selected === node.id;
  const isError = node.level === "ERROR";

  return (
    <>
      <button
        type="button"
        onClick={() => onSelect(node.id)}
        aria-pressed={isSelected}
        style={{
          display: "grid", gridTemplateColumns: "minmax(0, 1fr) 160px", gap: 8, alignItems: "center",
          width: "100%", textAlign: "left", padding: "6px 8px", paddingLeft: 8 + depth * 16,
          border: "none", borderBottom: "1px solid #f3f4f6", cursor: "pointer", fontSize: 13,
          background: isSelected ? "#eff6ff" : "transparent",
        }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          <Pill tone={isError ? "red" : TYPE_TONE[node.type] ?? "gray"}>{node.type}</Pill>
          <span style={{ fontWeight: 600 }}>{node.name ?? node.id}</span>
          <span style={{ color: "#6b7280", marginLeft: 6 }}>{fmtMs(node.latencyMs)}</span>
          {node.model && <span style={{ color: "#6b7280", marginLeft: 6 }}>{node.model}</span>}
        </span>
        <span aria-hidden style={{ position: "relative", height: 8, background: "#f3f4f6", borderRadius: 4 }}>
          <span style={{
            position: "absolute", left: `${left}%`, width: `${width}%`, top: 0, bottom: 0, borderRadius: 4,
            background: isError ? "#ec4647" : "#257de0",
          }} />
        </span>
      </button>
      {node.children.map((c) => (
        <TreeRow key={c.id} node={c} depth={depth + 1} selected={selected} onSelect={onSelect} range={range} />
      ))}
    </>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ fontSize: 13 }}>
      <div style={{ color: "#6b7280", fontSize: 11 }}>{label}</div>
      <div style={{ fontWeight: 500, wordBreak: "break-all" }}>{children}</div>
    </div>
  );
}

/** input, input_*, output, output_*, then anything else. */
const bucketRank = (k: string) => (k === "input" ? 0 : k.startsWith("input_") ? 1 : k === "output" ? 2 : k.startsWith("output_") ? 3 : 4);

function ObservationPanel({ o, trace }: { o: Observation; trace: TraceDetail }) {
  const scores = trace.scores.filter((s) => s.observationId === o.id);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={card}>
        <div style={{ fontSize: 16, fontWeight: 700, marginBottom: 8 }}>
          <Pill tone={o.level === "ERROR" ? "red" : TYPE_TONE[o.type] ?? "gray"}>{o.type}</Pill>
          {o.name ?? o.id}
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))", gap: 10 }}>
          <Field label="Start">{fmtTime(o.startTime)}</Field>
          <Field label="Latency">{fmtMs(o.latencyMs)}</Field>
          {o.model && <Field label="Model">{o.model}</Field>}
          {(o.usage.input !== null || o.usage.output !== null) && (
            <Field label="Tokens (in → out)">{fmtInt(o.usage.input)} → {fmtInt(o.usage.output)}</Field>
          )}
          {o.usageDetails && Object.keys(o.usageDetails).some((k) => k.startsWith("input_") || k.startsWith("output_")) && (
            <Field label="Token breakdown">
              {Object.entries(o.usageDetails).filter(([k]) => k !== "total").sort(([a], [b]) => bucketRank(a) - bucketRank(b) || a.localeCompare(b)).map(([k, v]) => `${k} ${fmtInt(v)}`).join(" · ")}
            </Field>
          )}
          {o.costUsd !== null && <Field label="Cost">{fmtUsd(o.costUsd)}</Field>}
          {o.promptName && <Field label="Prompt">{o.promptName} v{o.promptVersion ?? "?"}</Field>}
          <Field label="Level">{o.level}</Field>
        </div>
        {o.statusMessage && <div style={{ marginTop: 8, color: o.level === "ERROR" ? "#991b1b" : "#374151", fontSize: 13 }}>{o.statusMessage}</div>}
        <div style={{ marginTop: 12 }}><TraceActions traceId={o.traceId} observationId={o.id} /></div>
        {o.type === "generation" && (
          <a href={`#playground?trace=${encodeURIComponent(o.traceId)}&observation=${encodeURIComponent(o.id)}`}
            style={{ display: "inline-block", marginTop: 8, fontSize: 13, color: "#2563eb" }}>Open in playground →</a>
        )}
      </div>
      {o.modelParameters != null && (
        <div style={card}><div style={sectionTitle}>Model parameters</div><Payload value={o.modelParameters} /></div>
      )}
      <div style={card}><div style={sectionTitle}>Input</div><Payload value={o.input} /></div>
      <div style={card}><div style={sectionTitle}>Output</div><Payload value={o.output} /></div>
      {Object.keys(o.metadata).length > 0 && (
        <div style={card}><div style={sectionTitle}>Metadata</div><Payload value={o.metadata} /></div>
      )}
      <div style={card}>
        <div style={sectionTitle}>Observation scores</div>
        <ScoreList scores={scores} />
        <div style={{ marginTop: 8 }}>
          <ScoreForm target={{ traceId: o.traceId, observationId: o.id }} invalidate={["trace", trace.id]} />
        </div>
      </div>
    </div>
  );
}

export function TraceDetailPage({ id }: { id: string }) {
  const { data: trace, isLoading, error } = useQuery({
    queryKey: ["trace", id],
    queryFn: () => getTrace(id),
    retry: (n, err) => !(err instanceof ApiError && err.status === 404) && n < 1,
  });
  const notFound = error instanceof ApiError && error.status === 404;
  const [selected, setSelected] = useState<string | null>(null);
  const range = useMemo(() => timeRange(trace?.observations ?? []), [trace]);
  const selectedObs = trace?.observations.find((o) => o.id === selected) ?? null;

  const totals = useMemo(() => {
    const obs = trace?.observations ?? [];
    return {
      cost: obs.reduce((a, o) => a + (o.costUsd ?? 0), 0),
      tokensIn: obs.reduce((a, o) => a + (o.usage.input ?? 0), 0),
      tokensOut: obs.reduce((a, o) => a + (o.usage.output ?? 0), 0),
    };
  }, [trace]);

  return (
    <Layout current="#traces">
      <a href="#traces" style={{ color: "#2563eb", fontSize: 13 }}>← Traces</a>
      {notFound ? (
        <p style={{ color: "#dc2626" }}>
          Trace not found in project “{getProject() || "default"}”. It may belong to another project — switch project in the sidebar.
        </p>
      ) : (
        <PageState isLoading={isLoading} error={error} />
      )}
      {trace && (
        <>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: "8px 0 4px" }}>{trace.name ?? "(unnamed trace)"}</h1>
          <div style={{ fontSize: 12, color: "#6b7280", marginBottom: 12, fontFamily: "ui-monospace, monospace" }}>{trace.id}</div>
          <div style={{ marginBottom: 16 }}><TraceActions traceId={trace.id} /></div>

          <div style={{ ...card, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 12, marginBottom: 16 }}>
            <Field label="Time">{fmtTime(trace.timestamp)}</Field>
            <Field label="Latency">{fmtMs(traceLatencyMs(trace.observations))}</Field>
            <Field label="Tokens (in → out)">{fmtInt(totals.tokensIn)} → {fmtInt(totals.tokensOut)}</Field>
            <Field label="Cost">{fmtUsd(totals.cost)}</Field>
            <Field label="User">{trace.userId ?? "-"}</Field>
            <Field label="Session">
              {trace.sessionId ? <a href={`#session/${encodeURIComponent(trace.sessionId)}`} style={{ color: "#2563eb" }}>{trace.sessionId}</a> : "-"}
            </Field>
            <Field label="Environment">{trace.environment}</Field>
            {trace.release && <Field label="Release">{trace.release}</Field>}
            {trace.tags.length > 0 && <Field label="Tags">{trace.tags.map((t) => <Pill key={t}>{t}</Pill>)}</Field>}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 5fr) minmax(0, 6fr)", gap: 16, alignItems: "start" }}>
            <div style={{ ...card, padding: 0 }}>
              <div style={{ ...sectionTitle, padding: "12px 12px 4px" }}>Observations ({trace.observations.length})</div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-pressed={selected === null}
                style={{
                  display: "block", width: "100%", textAlign: "left", padding: "6px 8px", border: "none",
                  borderBottom: "1px solid #f3f4f6", cursor: "pointer", fontSize: 13, fontWeight: 600,
                  background: selected === null ? "#eff6ff" : "transparent",
                }}
              >
                Trace overview
              </button>
              {trace.tree.map((n) => (
                <TreeRow key={n.id} node={n} depth={0} selected={selected} onSelect={setSelected} range={range} />
              ))}
            </div>

            {selectedObs ? (
              <ObservationPanel o={selectedObs} trace={trace} />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <div style={card}><div style={sectionTitle}>Input</div><Payload value={trace.input} /></div>
                <div style={card}><div style={sectionTitle}>Output</div><Payload value={trace.output} /></div>
                {Object.keys(trace.metadata).length > 0 && (
                  <div style={card}><div style={sectionTitle}>Metadata</div><Payload value={trace.metadata} /></div>
                )}
                <div style={card}>
                  <div style={sectionTitle}>Scores</div>
                  <ScoreList scores={trace.scores} />
                  <div style={{ marginTop: 8 }}>
                    <ScoreForm target={{ traceId: trace.id }} invalidate={["trace", trace.id]} />
                  </div>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </Layout>
  );
}
