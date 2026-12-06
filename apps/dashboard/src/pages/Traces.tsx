import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Pill, buttonStyle, fmtInt, fmtMs, fmtTime, fmtUsd, inputStyle, preview, shortId } from "../components/format";
import { getTraces, type TraceSummary } from "../lib/api";

const PAGE_SIZE = 50;

type Filters = { userId: string; sessionId: string; name: string; tag: string; search: string; fullText: boolean };

/** Initial filters come from the hash query, e.g. #traces?sessionId=abc */
function filtersFromHash(query: URLSearchParams): Filters {
  return {
    userId: query.get("userId") ?? "",
    sessionId: query.get("sessionId") ?? "",
    name: query.get("name") ?? "",
    tag: query.get("tag") ?? "",
    search: query.get("search") ?? "",
    fullText: query.get("fullText") === "1",
  };
}

export function TracesPage({ query }: { query: URLSearchParams }) {
  const [draft, setDraft] = useState<Filters>(() => filtersFromHash(query));
  const [filters, setFilters] = useState<Filters>(draft);
  const [page, setPage] = useState(0);

  const { data, isLoading, error } = useQuery({
    queryKey: ["traces", filters, page],
    queryFn: () => getTraces({ ...filters, limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
  });

  const field = (key: "userId" | "sessionId" | "name" | "tag" | "search", placeholder: string) => (
    <input
      aria-label={placeholder}
      placeholder={placeholder}
      value={draft[key]}
      onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      style={inputStyle}
    />
  );

  return (
    <Layout current="#traces">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 16 }}>Traces</h1>
      <form
        style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 16 }}
        onSubmit={(e) => {
          e.preventDefault();
          setPage(0);
          setFilters(draft);
        }}
      >
        {field("search", "Search id, name, user, session")}
        <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13 }}>
          <input type="checkbox" checked={draft.fullText} onChange={(e) => setDraft({ ...draft, fullText: e.target.checked })} />
          Full text (input / output)
        </label>
        {field("name", "Name")}
        {field("userId", "User ID")}
        {field("sessionId", "Session ID")}
        {field("tag", "Tag")}
        <button type="submit" style={buttonStyle}>Filter</button>
      </form>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <>
          <DataTable<TraceSummary>
            columns={[
              { key: "timestamp", label: "Time", render: (r) => <span style={{ whiteSpace: "nowrap" }}>{fmtTime(r.timestamp)}</span> },
              {
                key: "name", label: "Name",
                render: (r) => (
                  <a href={`#trace/${encodeURIComponent(r.id)}`} style={{ color: "#2563eb", fontWeight: 600, whiteSpace: "nowrap" }}>
                    {r.name ?? shortId(r.id)}
                  </a>
                ),
              },
              { key: "input", label: "Input", render: (r) => <span style={{ color: "#4b5563" }}>{preview(r.input, 60)}</span> },
              { key: "output", label: "Output", render: (r) => <span style={{ color: "#4b5563" }}>{preview(r.output, 60)}</span> },
              {
                key: "sessionId", label: "Session",
                render: (r) => r.sessionId
                  ? <a href={`#session/${encodeURIComponent(r.sessionId)}`} style={{ color: "#2563eb" }}>{shortId(r.sessionId)}</a>
                  : "-",
              },
              { key: "userId", label: "User", render: (r) => <span style={{ whiteSpace: "nowrap" }}>{r.userId ?? "-"}</span> },
              { key: "latencyMs", label: "Latency", render: (r) => fmtMs(r.latencyMs) },
              {
                key: "usage", label: "Tokens",
                render: (r) => r.usage.input === null && r.usage.output === null
                  ? "-"
                  : <span style={{ whiteSpace: "nowrap" }}>{fmtInt(r.usage.input)} → {fmtInt(r.usage.output)}</span>,
              },
              { key: "costUsd", label: "Cost", render: (r) => fmtUsd(r.costUsd) },
              {
                key: "tags", label: "Tags",
                render: (r) => (
                  <>
                    {r.errorCount > 0 && <Pill tone="red">{r.errorCount} error</Pill>}{" "}
                    {r.tags.map((t) => <Pill key={t}>{t}</Pill>)}
                  </>
                ),
              },
            ]}
            rows={data.traces}
            emptyMessage="No traces. Send events to POST /v1/ingestion or OTLP to /v1/otel/v1/traces."
          />
          <div style={{ display: "flex", gap: 8, marginTop: 16, alignItems: "center" }}>
            <button type="button" style={inputStyle} disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button>
            <span style={{ fontSize: 13, color: "#6b7280" }}>Page {page + 1}</span>
            <button type="button" style={inputStyle} disabled={data.traces.length < PAGE_SIZE} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        </>
      )}
    </Layout>
  );
}
