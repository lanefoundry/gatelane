import { useQuery } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { ScoreForm, ScoreList } from "../components/ScoreForm";
import { PageState, Payload, Pill, card, fmtTime, sectionTitle, shortId } from "../components/format";
import { getSession, getSessions, type SessionSummary } from "../lib/api";

export function SessionsPage() {
  const { data, isLoading, error } = useQuery({ queryKey: ["sessions"], queryFn: () => getSessions({ limit: 100 }) });
  return (
    <Layout current="#sessions">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 24 }}>Sessions</h1>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<SessionSummary>
          columns={[
            {
              key: "id", label: "Session",
              render: (r) => <a href={`#session/${encodeURIComponent(r.id)}`} style={{ color: "#2563eb", fontWeight: 600 }}>{r.id}</a>,
            },
            { key: "traceCount", label: "Traces" },
            { key: "userIds", label: "Users", render: (r) => r.userIds.join(", ") || "-" },
            { key: "firstAt", label: "First", render: (r) => fmtTime(r.firstAt) },
            { key: "lastAt", label: "Last", render: (r) => fmtTime(r.lastAt) },
          ]}
          rows={data.sessions}
          emptyMessage="No sessions. Set sessionId on traces (or langfuse.session.id on OTel spans) to group them."
        />
      )}
    </Layout>
  );
}

export function SessionDetailPage({ id }: { id: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["session", id], queryFn: () => getSession(id) });
  return (
    <Layout current="#sessions">
      <a href="#sessions" style={{ color: "#2563eb", fontSize: 13 }}>← Sessions</a>
      <h1 style={{ fontSize: 22, fontWeight: 700, margin: "8px 0 16px" }}>Session {id}</h1>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 960 }}>
          <div style={card}>
            <div style={sectionTitle}>Session scores</div>
            <ScoreList scores={data.scores} />
            <div style={{ marginTop: 8 }}>
              <ScoreForm target={{ sessionId: id }} invalidate={["session", id]} />
            </div>
          </div>
          {data.traces.map((t, i) => (
            <div key={t.id} style={card}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 8 }}>
                <a href={`#trace/${encodeURIComponent(t.id)}`} style={{ color: "#2563eb", fontWeight: 600 }}>
                  #{i + 1} {t.name ?? shortId(t.id)}
                </a>
                <span style={{ fontSize: 12, color: "#6b7280" }}>
                  {t.tags.map((tag) => <Pill key={tag}>{tag}</Pill>)} {fmtTime(t.timestamp)}
                </span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <div><div style={sectionTitle}>Input</div><Payload value={t.input} /></div>
                <div><div style={sectionTitle}>Output</div><Payload value={t.output} /></div>
              </div>
            </div>
          ))}
        </div>
      )}
    </Layout>
  );
}
