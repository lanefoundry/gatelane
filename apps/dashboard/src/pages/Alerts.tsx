import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Layout } from "../components/Layout";
import { DataTable } from "../components/DataTable";
import { PageState, Pill, buttonStyle, card, fmtTime, inputStyle, sectionTitle } from "../components/format";
import {
  createAlert, deleteAlert, evaluateAlertsNow, getAlertEvents, getAlerts, testAlert, updateAlert,
  type AlertEvent, type AlertInput, type AlertRule, type MetricsView,
} from "../lib/api";
import { AGGREGATIONS, VIEW_FIELDS, fmtMeasure } from "./Dashboards";

const smallBtn = { ...buttonStyle, padding: "2px 8px", fontSize: 12, background: "#fff", color: "#374151", border: "1px solid #d1d5db" };

export function AlertsPage() {
  const qc = useQueryClient();
  const { data, isLoading, error } = useQuery({ queryKey: ["alerts"], queryFn: getAlerts });
  const [open, setOpen] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["alerts"] });
  const evaluate = useMutation({ mutationFn: evaluateAlertsNow, onSuccess: (r) => { setNote(`Evaluated ${r.results.length} rule(s).`); refresh(); } });
  const toggle = useMutation({ mutationFn: (a: AlertRule) => updateAlert(a.id, { enabled: !a.enabled }), onSuccess: refresh });
  const remove = useMutation({ mutationFn: (id: string) => deleteAlert(id), onSuccess: refresh });
  const test = useMutation({
    mutationFn: (id: string) => testAlert(id),
    onSuccess: (r, id) => {
      setNote(r.delivered ? `Test notification delivered (HTTP ${r.httpStatus}).` : `Test failed: ${r.error}`);
      qc.invalidateQueries({ queryKey: ["alert-events", id] });
    },
  });
  return (
    <Layout current="#alerts">
      <div style={{ display: "flex", alignItems: "center", marginBottom: 8 }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, marginRight: "auto" }}>Alerts</h1>
        <button type="button" style={buttonStyle} onClick={() => evaluate.mutate()} disabled={evaluate.isPending}>Evaluate now</button>
      </div>
      <p style={{ color: "#6b7280", fontSize: 13, marginBottom: 16 }}>
        Rules are evaluated by the worker’s cron trigger (every 5 minutes). A notification goes out when a rule starts firing or resolves.
      </p>
      {note && <div role="status" style={{ fontSize: 13, marginBottom: 8 }}>{note}</div>}
      <NewAlert onCreated={refresh} />
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<AlertRule & Record<string, unknown>>
          columns={[
            { key: "name", label: "Name", render: (a) => <button type="button" onClick={() => setOpen(open === a.id ? null : a.id)} style={{ background: "none", border: 0, color: "#2563eb", fontWeight: 600, cursor: "pointer", padding: 0 }}>{a.name}</button> },
            { key: "state", label: "State", render: (a) => (!a.enabled ? <Pill>disabled</Pill> : a.state === "firing" ? <Pill tone="red">● firing</Pill> : <Pill tone="blue">ok</Pill>) },
            { key: "rule", label: "Rule", render: (a) => <code style={{ fontSize: 12 }}>{a.query.metrics[0]!.aggregation}({a.query.metrics[0]!.measure}) {a.operator} {a.threshold} · {a.windowMinutes} min</code> },
            { key: "lastValue", label: "Last value", render: (a) => fmtMeasure(a.query.metrics[0]!.measure, a.lastValue) },
            { key: "channel", label: "Channel", render: (a) => `${a.channel} ${a.displayUrl}` },
            { key: "lastEvaluatedAt", label: "Evaluated", render: (a) => fmtTime(a.lastEvaluatedAt) },
            {
              key: "actions", label: "",
              render: (a) => (
                <span style={{ display: "flex", gap: 4 }}>
                  <button type="button" style={smallBtn} onClick={() => test.mutate(a.id)}>Test</button>
                  <button type="button" style={smallBtn} onClick={() => toggle.mutate(a)}>{a.enabled ? "Disable" : "Enable"}</button>
                  <button type="button" style={smallBtn} onClick={() => { if (window.confirm(`Delete alert "${a.name}"?`)) remove.mutate(a.id); }}>Delete</button>
                </span>
              ),
            },
          ]}
          rows={data.alerts as (AlertRule & Record<string, unknown>)[]}
          emptyMessage="No alert rules."
        />
      )}
      {open && <Events id={open} />}
    </Layout>
  );
}

function Events({ id }: { id: string }) {
  const { data, isLoading, error } = useQuery({ queryKey: ["alert-events", id], queryFn: () => getAlertEvents(id) });
  return (
    <div style={{ ...card, marginTop: 12 }}>
      <div style={sectionTitle}>Notifications</div>
      <PageState isLoading={isLoading} error={error} />
      {data && (
        <DataTable<AlertEvent & Record<string, unknown>>
          columns={[
            { key: "createdAt", label: "Time", render: (e) => fmtTime(e.createdAt) },
            { key: "status", label: "Status" },
            { key: "value", label: "Value", render: (e) => (e.value === null ? "no data" : String(e.value)) },
            { key: "delivery", label: "Delivery", render: (e) => (e.delivery === "success" ? `ok (HTTP ${e.httpStatus})` : <span style={{ color: "#dc2626" }}>{e.error}</span>) },
            { key: "attempts", label: "Attempts" },
          ]}
          rows={data.events as (AlertEvent & Record<string, unknown>)[]}
          emptyMessage="No notifications yet."
        />
      )}
    </div>
  );
}

function NewAlert({ onCreated }: { onCreated: () => void }) {
  const [f, setF] = useState({
    name: "", view: "observations" as MetricsView, measure: "count", aggregation: "count", filterColumn: "level", filterValue: "ERROR",
    windowMinutes: 15, operator: ">=" as AlertInput["operator"], threshold: "5", channel: "slack" as AlertInput["channel"], url: "", secret: "", cooldownMinutes: 60,
  });
  const create = useMutation({
    mutationFn: () => createAlert({
      name: f.name, windowMinutes: f.windowMinutes, operator: f.operator, threshold: Number(f.threshold), channel: f.channel, url: f.url,
      cooldownMinutes: f.cooldownMinutes, ...(f.channel === "webhook" && f.secret ? { secret: f.secret } : {}),
      query: {
        view: f.view, metrics: [{ measure: f.measure, aggregation: f.aggregation }],
        filters: f.filterColumn && f.filterValue ? [{ column: f.filterColumn, operator: "=", value: f.filterValue, type: "string" }] : [],
      },
    }),
    onSuccess: () => { setF({ ...f, name: "", url: "", secret: "" }); onCreated(); },
  });
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF({ ...f, [k]: v });
  const field = (label: string, node: React.ReactNode) => (
    <label style={{ display: "flex", flexDirection: "column", fontSize: 12, color: "#6b7280", gap: 2 }}>{label}{node}</label>
  );
  const sel = (label: string, value: string, onChange: (v: string) => void, opts: string[]) =>
    field(label, <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle}>{opts.map((o) => <option key={o} value={o}>{o || "(none)"}</option>)}</select>);
  return (
    <details style={{ ...card, marginBottom: 12 }}>
      <summary style={{ cursor: "pointer", fontWeight: 600 }}>New alert rule</summary>
      <form style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginTop: 12 }}
        onSubmit={(e) => { e.preventDefault(); create.mutate(); }}>
        {field("Name", <input aria-label="Alert name" required value={f.name} onChange={(e) => set("name", e.target.value)} style={inputStyle} />)}
        {sel("View", f.view, (v) => setF({ ...f, view: v as MetricsView, measure: "count", aggregation: "count", filterColumn: "" }), Object.keys(VIEW_FIELDS))}
        {sel("Measure", f.measure, (v) => setF({ ...f, measure: v, aggregation: v !== "count" && f.aggregation === "count" ? "avg" : f.aggregation }), VIEW_FIELDS[f.view].measures)}
        {sel("Aggregation", f.aggregation, (v) => set("aggregation", v), AGGREGATIONS)}
        {sel("Filter on", f.filterColumn, (v) => set("filterColumn", v), ["", ...VIEW_FIELDS[f.view].dims])}
        {f.filterColumn && field("equals", <input aria-label="Alert filter value" value={f.filterValue} onChange={(e) => set("filterValue", e.target.value)} style={inputStyle} />)}
        {sel("Operator", f.operator, (v) => set("operator", v as AlertInput["operator"]), [">", ">=", "<", "<="])}
        {field("Threshold", <input aria-label="Threshold" type="number" step="any" required value={f.threshold} onChange={(e) => set("threshold", e.target.value)} style={{ ...inputStyle, width: 90 }} />)}
        {field("Window (min)", <input aria-label="Window minutes" type="number" min={1} value={f.windowMinutes} onChange={(e) => set("windowMinutes", Number(e.target.value))} style={{ ...inputStyle, width: 80 }} />)}
        {field("Cooldown (min)", <input aria-label="Cooldown minutes" type="number" min={0} value={f.cooldownMinutes} onChange={(e) => set("cooldownMinutes", Number(e.target.value))} style={{ ...inputStyle, width: 80 }} />)}
        {sel("Channel", f.channel, (v) => set("channel", v as AlertInput["channel"]), ["slack", "webhook"])}
        {field(f.channel === "slack" ? "Slack incoming webhook URL" : "Webhook URL",
          <input aria-label="Channel URL" required type="url" value={f.url} onChange={(e) => set("url", e.target.value)} style={{ ...inputStyle, width: 320 }}
            placeholder={f.channel === "slack" ? "https://hooks.slack.com/services/…" : "https://…"} />)}
        {f.channel === "webhook" && field("Signing secret (optional, ≥16 chars)", <input aria-label="Signing secret" type="password" value={f.secret} onChange={(e) => set("secret", e.target.value)} style={inputStyle} />)}
        <button type="submit" style={buttonStyle} disabled={create.isPending}>Create</button>
        {create.error && <span style={{ color: "#dc2626", fontSize: 13, width: "100%" }}>{String(create.error)}</span>}
      </form>
    </details>
  );
}
