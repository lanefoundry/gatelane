import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, buttonStyle, fmtScore, fmtTime, inputStyle, shortId } from "../components/format";
import { getScores, type Score } from "../lib/api";

type Row = Score & Record<string, unknown>;

export function ScoresPage() {
  const [draft, setDraft] = useState({ name: "", source: "" });
  const [filters, setFilters] = useState(draft);
  const { data, isLoading, error } = useQuery({
    queryKey: ["scores", filters],
    queryFn: () => getScores({ ...filters, limit: 200 }),
  });

  return (
    <Layout current="#scores">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 16 }}>Scores</h1>
      <form
        style={{ display: "flex", gap: 8, marginBottom: 16 }}
        onSubmit={(e) => { e.preventDefault(); setFilters(draft); }}
      >
        <input aria-label="Score name" placeholder="Name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} style={inputStyle} />
        <select aria-label="Source" value={draft.source} onChange={(e) => setDraft({ ...draft, source: e.target.value })} style={inputStyle}>
          <option value="">All sources</option>
          <option value="API">API</option>
          <option value="EVAL">Eval</option>
          <option value="ANNOTATION">Annotation</option>
        </select>
        <button type="submit" style={buttonStyle}>Filter</button>
      </form>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<Row>
          columns={[
            { key: "timestamp", label: "Time", render: (r) => fmtTime(r.timestamp) },
            { key: "name", label: "Name" },
            { key: "value", label: "Value", render: (r) => (r.dataType === "BOOLEAN" ? (r.value === 1 ? "true" : "false") : fmtScore(r.value)) },
            { key: "source", label: "Source" },
            {
              key: "traceId", label: "Target",
              render: (r) => r.traceId
                ? <a href={`#trace/${encodeURIComponent(r.traceId)}`} style={{ color: "#2563eb" }}>trace {shortId(r.traceId)}</a>
                : r.sessionId
                  ? <a href={`#session/${encodeURIComponent(r.sessionId)}`} style={{ color: "#2563eb" }}>session {shortId(r.sessionId)}</a>
                  : "-",
            },
            { key: "comment", label: "Comment", render: (r) => r.comment ?? "" },
          ]}
          rows={data.scores as Row[]}
          emptyMessage="No scores yet. POST /v1/scores, or add one from a trace."
        />
      )}
    </Layout>
  );
}
