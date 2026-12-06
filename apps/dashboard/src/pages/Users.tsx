import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, buttonStyle, card, fmtInt, fmtMs, fmtTime, fmtUsd, inputStyle, preview, sectionTitle, shortId } from "../components/format";
import { getSessions, getTraces, getUser, getUsers, type SessionSummary, type TraceSummary, type UserSummary } from "../lib/api";

const link = { color: "#2563eb", fontWeight: 600 } as const;

export function UsersPage() {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const { data, isLoading, error } = useQuery({ queryKey: ["users", search], queryFn: () => getUsers({ search, limit: 200 }) });
  return (
    <Layout current="#users">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 16 }}>Users</h1>
      <form style={{ display: "flex", gap: 8, marginBottom: 16 }} onSubmit={(e) => { e.preventDefault(); setSearch(draft); }}>
        <input aria-label="Search user ID" placeholder="Search user ID" value={draft} onChange={(e) => setDraft(e.target.value)} style={inputStyle} />
        <button type="submit" style={buttonStyle}>Search</button>
      </form>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<UserSummary>
          columns={[
            { key: "id", label: "User", render: (r) => <a href={`#user/${encodeURIComponent(r.id)}`} style={link}>{r.id}</a> },
            { key: "traceCount", label: "Traces", render: (r) => fmtInt(r.traceCount) },
            { key: "sessionCount", label: "Sessions", render: (r) => fmtInt(r.sessionCount) },
            { key: "errorCount", label: "Errors", render: (r) => fmtInt(r.errorCount) },
            { key: "usage", label: "Tokens", render: (r) => <span style={{ whiteSpace: "nowrap" }}>{fmtInt(r.usage.input)} → {fmtInt(r.usage.output)}</span> },
            { key: "costUsd", label: "Cost", render: (r) => fmtUsd(r.costUsd) },
            { key: "firstAt", label: "First seen", render: (r) => fmtTime(r.firstAt) },
            { key: "lastAt", label: "Last seen", render: (r) => fmtTime(r.lastAt) },
          ]}
          rows={data.users}
          emptyMessage="No users. Set userId on traces (or langfuse.user.id / user.id on OTel spans)."
        />
      )}
    </Layout>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div style={{ fontSize: 12, color: "#6b7280" }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700 }}>{value}</div>
    </div>
  );
}

export function UserDetailPage({ id }: { id: string }) {
  const user = useQuery({ queryKey: ["user", id], queryFn: () => getUser(id) });
  const traces = useQuery({ queryKey: ["traces", { userId: id }], queryFn: () => getTraces({ userId: id, limit: 50 }) });
  const sessions = useQuery({ queryKey: ["sessions", { userId: id }], queryFn: () => getSessions({ userId: id, limit: 50 }) });
  const u = user.data;
  return (
    <Layout current="#users">
      <a href="#users" style={{ color: "#2563eb", fontSize: 13 }}>← Users</a>
      <h1 style={{ fontSize: 22, fontWeight: 700, margin: "8px 0 16px" }}>User {id}</h1>
      <PageState isLoading={user.isLoading} error={user.error} />
      {u && (
        <div style={{ ...card, display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 16, marginBottom: 16 }}>
          <Stat label="Traces" value={fmtInt(u.traceCount)} />
          <Stat label="Sessions" value={fmtInt(u.sessionCount)} />
          <Stat label="Observations" value={fmtInt(u.observationCount)} />
          <Stat label="Errors" value={fmtInt(u.errorCount)} />
          <Stat label="Tokens" value={`${fmtInt(u.usage.input)} → ${fmtInt(u.usage.output)}`} />
          <Stat label="Cost" value={fmtUsd(u.costUsd)} />
          <div style={{ gridColumn: "span 6", fontSize: 12, color: "#6b7280" }}>First seen {fmtTime(u.firstAt)} · last seen {fmtTime(u.lastAt)}</div>
        </div>
      )}
      <div style={sectionTitle}>
        Recent traces · <a href={`#traces?userId=${encodeURIComponent(id)}`} style={{ color: "#2563eb" }}>all traces</a>
      </div>
      <PageState isLoading={traces.isLoading} error={traces.error} />
      {traces.data && (
        <DataTable<TraceSummary>
          columns={[
            { key: "timestamp", label: "Time", render: (r) => fmtTime(r.timestamp) },
            { key: "name", label: "Name", render: (r) => <a href={`#trace/${encodeURIComponent(r.id)}`} style={link}>{r.name ?? shortId(r.id)}</a> },
            { key: "input", label: "Input", render: (r) => <span style={{ color: "#4b5563" }}>{preview(r.input, 60)}</span> },
            { key: "latencyMs", label: "Latency", render: (r) => fmtMs(r.latencyMs) },
            { key: "costUsd", label: "Cost", render: (r) => fmtUsd(r.costUsd) },
          ]}
          rows={traces.data.traces}
          emptyMessage="No traces."
        />
      )}
      {sessions.data && sessions.data.sessions.length > 0 && (
        <>
          <div style={{ ...sectionTitle, marginTop: 16 }}>Sessions</div>
          <DataTable<SessionSummary>
            columns={[
              { key: "id", label: "Session", render: (r) => <a href={`#session/${encodeURIComponent(r.id)}`} style={link}>{r.id}</a> },
              { key: "traceCount", label: "Traces" },
              { key: "lastAt", label: "Last", render: (r) => fmtTime(r.lastAt) },
            ]}
            rows={sessions.data.sessions}
            emptyMessage="No sessions."
          />
        </>
      )}
    </Layout>
  );
}
