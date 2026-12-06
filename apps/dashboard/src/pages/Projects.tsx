import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, buttonStyle, card, fmtInt, fmtTime, inputStyle, sectionTitle } from "../components/format";
import {
  apiBaseUrl, createApiKey, createProject, getApiKeys, getProjects, renameProject, revokeApiKey,
  type ApiKey, type Project,
} from "../lib/api";

const link = { color: "#2563eb", fontWeight: 600, background: "none", border: "none", cursor: "pointer", padding: 0, fontSize: 14 } as const;
const errorText = { color: "#b91c1c", fontSize: 13, marginTop: 8 } as const;

export function ProjectsPage() {
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: ["projects"], queryFn: getProjects, retry: false });
  const [name, setName] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => createProject(name.trim()),
    onSuccess: (p) => { setName(""); setSelected(p.id); void qc.invalidateQueries({ queryKey: ["projects"] }); },
  });
  const forbidden = projects.error && /403|admin/.test(String(projects.error));
  const current = projects.data?.projects.find((p) => p.id === selected) ?? null;

  return (
    <Layout current="#projects">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Projects</h1>
      <p style={{ color: "#4b5563", fontSize: 14, marginBottom: 16 }}>
        Each project keeps its own traces, dashboards, alerts, prompts, evaluation setup and LLM connections, and gets its own API keys. Inside a project,
        tell production and test apart with the trace <code>environment</code>.
      </p>
      {forbidden ? (
        <div style={card}>Only the admin token (GATELANE_ADMIN_TOKEN) can manage projects.</div>
      ) : (
        <>
          <form
            style={{ display: "flex", gap: 8, marginBottom: 16 }}
            onSubmit={(e) => { e.preventDefault(); if (name.trim()) create.mutate(); }}
          >
            <input aria-label="New project name" placeholder="New project name" value={name} onChange={(e) => setName(e.target.value)} style={inputStyle} />
            <button type="submit" style={buttonStyle} disabled={create.isPending}>Create project</button>
          </form>
          {create.error && <div style={errorText}>{String((create.error as Error).message)}</div>}
          <PageState isLoading={projects.isLoading} error={forbidden ? null : projects.error} />
          {projects.data && (
            <DataTable<Project>
              columns={[
                { key: "name", label: "Project", render: (r) => <button type="button" style={link} onClick={() => setSelected(r.id)}>{r.name}</button> },
                { key: "id", label: "ID", render: (r) => <code>{r.id}</code> },
                { key: "traceCount", label: "Traces", render: (r) => fmtInt(r.traceCount) },
                { key: "lastTraceAt", label: "Last trace", render: (r) => fmtTime(r.lastTraceAt) },
                { key: "keyCount", label: "Active keys", render: (r) => fmtInt(r.keyCount) },
              ]}
              rows={projects.data.projects}
              emptyMessage="No projects."
            />
          )}
          {current && <ProjectDetail key={current.id} project={current} />}
        </>
      )}
    </Layout>
  );
}

function ProjectDetail({ project }: { project: Project }) {
  const qc = useQueryClient();
  const keys = useQuery({ queryKey: ["api-keys", project.id], queryFn: () => getApiKeys(project.id) });
  const [newName, setNewName] = useState(project.name);
  const [note, setNote] = useState("");
  const [created, setCreated] = useState<(ApiKey & { secretKey: string }) | null>(null);
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: ["api-keys", project.id] });
    void qc.invalidateQueries({ queryKey: ["projects"] });
  };
  const rename = useMutation({ mutationFn: () => renameProject(project.id, newName.trim()), onSuccess: invalidate });
  const makeKey = useMutation({
    mutationFn: () => createApiKey(project.id, note.trim() || undefined),
    onSuccess: (k) => { setCreated(k); setNote(""); invalidate(); },
  });
  const revoke = useMutation({ mutationFn: (keyId: string) => revokeApiKey(project.id, keyId), onSuccess: invalidate });

  return (
    <div style={{ ...card, marginTop: 24 }}>
      <h2 style={sectionTitle}>{project.name} <span style={{ color: "#6b7280", fontWeight: 400 }}>({project.id})</span></h2>
      <form style={{ display: "flex", gap: 8, marginBottom: 16 }} onSubmit={(e) => { e.preventDefault(); if (newName.trim()) rename.mutate(); }}>
        <input aria-label="Project name" value={newName} onChange={(e) => setNewName(e.target.value)} style={inputStyle} />
        <button type="submit" style={buttonStyle} disabled={rename.isPending || newName.trim() === project.name}>Rename</button>
      </form>
      {rename.error && <div style={errorText}>{String((rename.error as Error).message)}</div>}

      <h3 style={{ fontSize: 15, fontWeight: 600, margin: "16px 0 8px" }}>API keys</h3>
      <form style={{ display: "flex", gap: 8, marginBottom: 12 }} onSubmit={(e) => { e.preventDefault(); makeKey.mutate(); }}>
        <input aria-label="Key note" placeholder="Note (e.g. production backend)" value={note} onChange={(e) => setNote(e.target.value)} style={inputStyle} />
        <button type="submit" style={buttonStyle} disabled={makeKey.isPending}>Create key</button>
      </form>
      {created && (
        <div style={{ background: "#fef3c7", border: "1px solid #f59e0b", borderRadius: 6, padding: 12, marginBottom: 12 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Copy the secret key now: it is not shown again.</div>
          <pre style={{ fontSize: 12, whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0 }}>{[
            `LANGFUSE_BASEURL=${apiBaseUrl()}`,
            `LANGFUSE_PUBLIC_KEY=${created.publicKey}`,
            `LANGFUSE_SECRET_KEY=${created.secretKey}`,
            "LANGFUSE_TRACING_ENVIRONMENT=production",
          ].join("\n")}</pre>
          <button type="button" style={{ ...buttonStyle, marginTop: 8 }} onClick={() => setCreated(null)}>Done</button>
        </div>
      )}
      <PageState isLoading={keys.isLoading} error={keys.error} />
      {keys.data && (
        <DataTable<ApiKey>
          columns={[
            { key: "publicKey", label: "Public key", render: (r) => <code>{r.publicKey}</code> },
            { key: "secretHint", label: "Secret", render: (r) => <code>{r.secretHint}</code> },
            { key: "note", label: "Note", render: (r) => r.note ?? "" },
            { key: "createdAt", label: "Created", render: (r) => fmtTime(r.createdAt) },
            { key: "lastUsedAt", label: "Last used", render: (r) => (r.lastUsedAt ? fmtTime(r.lastUsedAt) : "never") },
            {
              key: "revokedAt", label: "",
              render: (r) => r.revokedAt
                ? <span style={{ color: "#6b7280" }}>revoked {fmtTime(r.revokedAt)}</span>
                : <button type="button" style={buttonStyle} onClick={() => { if (window.confirm(`Revoke ${r.publicKey}? Apps using it stop sending traces.`)) revoke.mutate(r.id); }}>Revoke</button>,
            },
          ]}
          rows={keys.data.apiKeys}
          emptyMessage="No keys yet. Without a key, only the admin or capture token can write to this project."
        />
      )}
    </div>
  );
}
