import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Pill, buttonStyle, card, fmtTime, inputStyle, sectionTitle } from "../components/format";
import {
  createPromptAutomation, deletePromptAutomation, getPromptAutomationExecutions, getPromptAutomations, getProtectedLabels,
  protectPromptLabel, rotatePromptAutomationSecret, testPromptAutomation, unprotectPromptLabel, updatePromptAutomation,
  type PromptAutomation, type PromptAutomationExecution,
} from "../lib/api";

const EVENTS = ["created", "updated", "deleted"] as const;
const small = { ...inputStyle, cursor: "pointer", padding: "2px 8px" };

function ProtectedLabels() {
  const qc = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["protected-labels"], queryFn: getProtectedLabels });
  const [label, setLabel] = useState("");
  const refresh = () => void qc.invalidateQueries({ queryKey: ["protected-labels"] });
  const add = useMutation({ mutationFn: () => protectPromptLabel(label.trim()), onSuccess: () => { setLabel(""); refresh(); } });
  const remove = useMutation({ mutationFn: unprotectPromptLabel, onSuccess: refresh });
  const err = add.error ?? remove.error ?? error;
  return (
    <section style={{ ...card, marginBottom: 24 }}>
      <h2 style={sectionTitle}>Protected labels</h2>
      <p style={{ color: "#6b7280", fontSize: 13, margin: "4px 0 12px" }}>
        Only the admin token (<code>GATELANE_ADMIN_TOKEN</code>) may set, move, remove or delete these labels. Other tokens get 403.
        {data && !data.admin && " You are signed in with a non-admin token: you can view this list but not change it."}
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {data?.labels.length === 0 && <span style={{ color: "#6b7280", fontSize: 13 }}>No protected labels.</span>}
        {data?.labels.map((l) => (
          <span key={l} style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
            <Pill tone="amber">🔒 {l}</Pill>
            {data.admin && <button type="button" style={small} aria-label={`Unprotect ${l}`} onClick={() => remove.mutate(l)}>×</button>}
          </span>
        ))}
        {data?.admin && (
          <form style={{ display: "flex", gap: 8 }} onSubmit={(e) => { e.preventDefault(); if (label.trim()) add.mutate(); }}>
            <input aria-label="Label to protect" placeholder="e.g. production" value={label} onChange={(e) => setLabel(e.target.value)} style={inputStyle} />
            <button type="submit" style={buttonStyle} disabled={!label.trim() || add.isPending}>Protect</button>
          </form>
        )}
      </div>
      {err && <p style={{ color: "#dc2626", fontSize: 13, marginTop: 8 }}>{String(err)}</p>}
    </section>
  );
}

function CreateAutomation({ onCreated }: { onCreated: (secret?: string) => void }) {
  const empty = { name: "", type: "webhook" as "webhook" | "github-dispatch", url: "", repository: "", token: "", eventType: "", promptNames: "", events: ["created", "updated"] as string[] };
  const [f, setF] = useState(empty);
  const create = useMutation({
    mutationFn: () => createPromptAutomation({
      name: f.name.trim(),
      events: f.events,
      ...(f.promptNames.trim() ? { promptNames: f.promptNames.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
      action: f.type === "webhook"
        ? { type: "webhook", url: f.url.trim() }
        : { type: "github-dispatch", repository: f.repository.trim(), token: f.token.trim(), ...(f.eventType.trim() ? { eventType: f.eventType.trim() } : {}) },
    }),
    onSuccess: (res) => { setF(empty); onCreated(res.secret); },
  });
  const valid = f.name.trim() && f.events.length > 0 && (f.type === "webhook" ? f.url.trim() : f.repository.trim() && f.token.trim());
  return (
    <form style={{ ...card, display: "grid", gap: 10, marginBottom: 16, maxWidth: 720 }} onSubmit={(e) => { e.preventDefault(); if (valid) create.mutate(); }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input aria-label="Automation name" placeholder="name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} style={inputStyle} />
        <select aria-label="Action type" value={f.type} onChange={(e) => setF({ ...f, type: e.target.value as typeof f.type })} style={inputStyle}>
          <option value="webhook">Webhook</option>
          <option value="github-dispatch">GitHub repository_dispatch</option>
        </select>
        <input aria-label="Prompt names" placeholder="prompt names, comma separated (empty = all)" value={f.promptNames}
          onChange={(e) => setF({ ...f, promptNames: e.target.value })} style={{ ...inputStyle, minWidth: 280 }} />
      </div>
      {f.type === "webhook" ? (
        <input aria-label="Webhook URL" placeholder="https://example.com/hooks/prompts" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} style={inputStyle} />
      ) : (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input aria-label="Repository" placeholder="owner/repo" value={f.repository} onChange={(e) => setF({ ...f, repository: e.target.value })} style={inputStyle} />
          <input aria-label="GitHub token" type="password" placeholder="GitHub token (stored encrypted)" value={f.token} onChange={(e) => setF({ ...f, token: e.target.value })} style={{ ...inputStyle, minWidth: 260 }} />
          <input aria-label="Event type" placeholder="event_type (langfuse-prompt-update)" value={f.eventType} onChange={(e) => setF({ ...f, eventType: e.target.value })} style={inputStyle} />
        </div>
      )}
      <div style={{ display: "flex", gap: 16, alignItems: "center", fontSize: 13 }}>
        Fire on:
        {EVENTS.map((ev) => (
          <label key={ev} style={{ display: "flex", gap: 4, alignItems: "center" }}>
            <input type="checkbox" checked={f.events.includes(ev)}
              onChange={(e) => setF({ ...f, events: e.target.checked ? [...f.events, ev] : f.events.filter((x) => x !== ev) })} />
            {ev}
          </label>
        ))}
        <button type="submit" style={{ ...buttonStyle, marginLeft: "auto" }} disabled={!valid || create.isPending}>Create automation</button>
      </div>
      {create.error && <span style={{ color: "#dc2626", fontSize: 13 }}>{String(create.error)}</span>}
    </form>
  );
}

function Executions({ id }: { id: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["prompt-automation-executions", id], queryFn: () => getPromptAutomationExecutions(id) });
  return (
    <div style={{ marginTop: 12 }}>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<PromptAutomationExecution>
          columns={[
            { key: "createdAt", label: "Time", render: (r) => fmtTime(r.createdAt) },
            { key: "action", label: "Event" },
            { key: "promptName", label: "Prompt", render: (r) => `${r.promptName} v${r.promptVersion}` },
            { key: "status", label: "Status", render: (r) => <Pill tone={r.status === "success" ? "blue" : "red"}>{r.status}{r.httpStatus ? ` ${r.httpStatus}` : ""}</Pill> },
            { key: "attempts", label: "Attempts" },
            { key: "error", label: "Error", render: (r) => r.error ?? "" },
          ]}
          rows={data.executions}
          emptyMessage="No deliveries yet."
        />
      )}
    </div>
  );
}

export function PromptAutomationsPage() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["prompt-automations"], queryFn: getPromptAutomations });
  const [secret, setSecret] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["prompt-automations"] });
    void qc.invalidateQueries({ queryKey: ["prompt-automation-executions"] });
  };
  const toggle = useMutation({ mutationFn: (a: PromptAutomation) => updatePromptAutomation(a.id, { enabled: !a.enabled }), onSuccess: refresh });
  const remove = useMutation({ mutationFn: deletePromptAutomation, onSuccess: refresh });
  const test = useMutation({
    mutationFn: testPromptAutomation,
    onSuccess: (r) => { setTestResult(r.status === "success" ? `Test delivered (HTTP ${r.httpStatus}).` : `Test failed: ${r.error ?? r.httpStatus}`); refresh(); },
  });
  const rotate = useMutation({ mutationFn: rotatePromptAutomationSecret, onSuccess: (r) => { setSecret(r.secret); refresh(); } });

  return (
    <Layout current="#prompt-automations">
      <h1 style={{ fontSize: 24, fontWeight: 700, marginBottom: 8 }}>Prompt automations</h1>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 16, maxWidth: 820 }}>
        When a prompt version is created, updated (labels moved) or deleted, POST a webhook signed like Langfuse's
        (<code>x-langfuse-signature</code>) or trigger a GitHub <code>repository_dispatch</code> whose <code>client_payload</code> is the
        prompt — a workflow can then test, deploy or commit it to the repository. Secrets are stored encrypted (<code>GATELANE_ENCRYPTION_KEY</code>).
      </p>
      <ProtectedLabels />
      <h2 style={{ ...sectionTitle, marginBottom: 8 }}>Automations</h2>
      <CreateAutomation onCreated={(s) => { setSecret(s ?? null); refresh(); }} />
      {secret && (
        <div role="status" style={{ ...card, borderColor: "#f59e0b", marginBottom: 16 }}>
          <strong>Signing secret — copy it now, it is not shown again:</strong> <code>{secret}</code>
          <button type="button" style={{ ...small, marginLeft: 8 }} onClick={() => setSecret(null)}>Dismiss</button>
        </div>
      )}
      {testResult && <p role="status" style={{ fontSize: 13, marginBottom: 8 }}>{testResult}</p>}
      {(toggle.error ?? remove.error ?? test.error ?? rotate.error) && (
        <p style={{ color: "#dc2626", fontSize: 13 }}>{String(toggle.error ?? remove.error ?? test.error ?? rotate.error)}</p>
      )}
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<PromptAutomation>
          columns={[
            { key: "name", label: "Name", render: (a) => <button type="button" style={{ ...small, border: "none", background: "none", color: "#2563eb" }} onClick={() => setOpen(open === a.id ? null : a.id)}>{a.name}</button> },
            { key: "action", label: "Target", render: (a) => a.action.type === "webhook"
              ? <span>Webhook <code>{a.action.url}</code></span>
              : <span>GitHub <code>{a.action.url.replace(/^https:\/\/api\.github\.com\/repos\//, "").replace(/\/dispatches$/, "")}</code> · {a.action.eventType}</span> },
            { key: "events", label: "Events", render: (a) => a.events.join(", ") },
            { key: "promptNames", label: "Prompts", render: (a) => a.promptNames?.join(", ") ?? "all" },
            { key: "lastExecution", label: "Last delivery", render: (a) => a.lastExecution
              ? <Pill tone={a.lastExecution.status === "success" ? "blue" : "red"}>{a.lastExecution.status}{a.lastExecution.httpStatus ? ` ${a.lastExecution.httpStatus}` : ""}</Pill>
              : "—" },
            { key: "id", label: "", render: (a) => (
              <span style={{ display: "flex", gap: 6 }}>
                <button type="button" style={small} onClick={() => toggle.mutate(a)}>{a.enabled ? "Disable" : "Enable"}</button>
                <button type="button" style={small} onClick={() => test.mutate(a.id)}>Test</button>
                {a.action.type === "webhook" && <button type="button" style={small} onClick={() => rotate.mutate(a.id)}>Rotate secret</button>}
                <button type="button" style={small} onClick={() => remove.mutate(a.id)}>Delete</button>
              </span>
            ) },
          ]}
          rows={data.automations}
          emptyMessage="No automations yet."
        />
      )}
      {open && <Executions id={open} />}
    </Layout>
  );
}
