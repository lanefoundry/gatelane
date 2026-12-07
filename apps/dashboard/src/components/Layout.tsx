import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorBoundary } from "./ErrorBoundary";
import { getEnvironment, getEnvironments, getProject, getProjects, getToken, setEnvironment, setProject, setToken, whoami } from "../lib/api";

const NAV_ITEMS = [
  { label: "Traces", href: "#traces" },
  { label: "Sessions", href: "#sessions" },
  { label: "Users", href: "#users" },
  { label: "Metrics", href: "#metrics" },
  { label: "Dashboards", href: "#dashboards" },
  { label: "Alerts", href: "#alerts" },
  { label: "Scores", href: "#scores" },
  { label: "Prompts", href: "#prompts" },
  { label: "Prompt automations", href: "#prompt-automations" },
  { label: "Playground", href: "#playground" },
  { label: "Evaluators", href: "#evaluators" },
  { label: "Annotation", href: "#annotation" },
  { label: "Eval datasets", href: "#eval-datasets" },
  { label: "Model prices", href: "#model-prices" },
  { label: "Captures", href: "#captures" },
  { label: "Datasets", href: "#datasets" },
  { label: "Replay Runs", href: "#replay-runs" },
  { label: "Promotions", href: "#promotions" },
  { label: "Canary", href: "#canary" },
  { label: "Scan", href: "#scan" },
  { label: "Audit Log", href: "#audit-log" },
  { label: "Projects", href: "#projects" },
];

export function Layout({ children, current }: { children: ReactNode; current: string }) {
  return (
    <div style={{ display: "flex", minHeight: "100vh", fontFamily: "system-ui, sans-serif" }}>
      <nav style={{
        width: 220,
        background: "#111827",
        color: "#f9fafb",
        padding: "24px 0",
        flexShrink: 0,
      }}>
        <div style={{ padding: "0 20px 24px", fontSize: 18, fontWeight: 700, letterSpacing: -0.5 }}>
          gatelane
        </div>
        <ScopeSwitcher current={current} />
        {NAV_ITEMS.map((item) => (
          <a
            key={item.href}
            href={item.href}
            style={{
              display: "block",
              padding: "10px 20px",
              color: current === item.href ? "#60a5fa" : "#9ca3af",
              textDecoration: "none",
              fontSize: 14,
              fontWeight: current === item.href ? 600 : 400,
              background: current === item.href ? "#1f2937" : "transparent",
            }}
          >
            {item.label}
          </a>
        ))}
        <TokenField />
        <div style={{ padding: "24px 20px 0", fontSize: 11, color: "#6b7280" }}>
          v0.0.0-dev
        </div>
      </nav>
      <main style={{ flex: 1, padding: 32, background: "#f9fafb" }}>
        <ErrorBoundary>{children}</ErrorBoundary>
      </main>
    </div>
  );
}

function TokenField() {
  const [value, setValue] = useState(getToken());
  const [saved, setSaved] = useState(false);
  const queryClient = useQueryClient();
  return (
    <form
      style={{ padding: "24px 20px 0" }}
      onSubmit={(e) => {
        e.preventDefault();
        setToken(value.trim());
        setSaved(true);
        void queryClient.invalidateQueries();
      }}
    >
      <label htmlFor="api-token" style={{ display: "block", fontSize: 11, color: "#9ca3af", marginBottom: 6 }}>
        API token
      </label>
      <input
        id="api-token"
        type="password"
        autoComplete="off"
        value={value}
        onChange={(e) => { setValue(e.target.value); setSaved(false); }}
        style={{
          width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 4,
          border: "1px solid #374151", background: "#1f2937", color: "#f9fafb",
        }}
      />
      <button
        type="submit"
        style={{
          marginTop: 6, padding: "4px 10px", fontSize: 12, borderRadius: 4, cursor: "pointer",
          border: "1px solid #374151", background: "#374151", color: "#f9fafb",
        }}
      >
        {saved ? "Saved" : "Save"}
      </button>
    </form>
  );
}

const selectStyle = {
  width: "100%", padding: "6px 8px", fontSize: 12, borderRadius: 4,
  border: "1px solid #374151", background: "#1f2937", color: "#f9fafb",
} as const;
const labelStyle = { display: "block", fontSize: 11, color: "#9ca3af", marginBottom: 4 } as const;

/**
 * Project and environment for every page. The admin token can switch projects;
 * a project API key is fixed to its own project (shown, not switchable).
 * Switching project from a detail page (e.g. #trace/<id>) goes to that section's
 * list page (`current`), because the record usually does not exist in the new project.
 */
function ScopeSwitcher({ current: section }: { current: string }) {
  const queryClient = useQueryClient();
  const [project, setProj] = useState(getProject());
  const [environment, setEnv] = useState(getEnvironment());
  const me = useQuery({ queryKey: ["whoami", project], queryFn: whoami, retry: false });
  const projects = useQuery({ queryKey: ["projects"], queryFn: getProjects, retry: false, enabled: me.data?.kind === "admin" || me.data?.kind === "capture" });
  const envs = useQuery({ queryKey: ["environments", project], queryFn: getEnvironments, retry: false, enabled: !!me.data });

  const refresh = () => void queryClient.resetQueries({ predicate: (q) => q.queryKey[0] !== "projects" });
  const pickProject = (id: string) => {
    setProject(id);
    setProj(id);
    setEnvironment("");
    setEnv("");
    const path = window.location.hash.split("?", 1)[0];
    if (path && path !== section) window.location.hash = section;
    refresh();
  };
  const pickEnv = (env: string) => {
    setEnvironment(env);
    setEnv(env);
    refresh();
  };

  const current = me.data?.projectId ?? (project || "default");
  const envNames = new Set((envs.data?.environments ?? []).map((e) => e.name));
  if (environment) envNames.add(environment);

  return (
    <div style={{ padding: "0 20px 16px", display: "grid", gap: 10 }}>
      <div>
        <label htmlFor="project" style={labelStyle}>Project</label>
        {projects.data ? (
          <select id="project" value={current} onChange={(e) => pickProject(e.target.value)} style={selectStyle}>
            {projects.data.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        ) : (
          <div style={{ fontSize: 13, color: "#f9fafb" }}>{me.data ? current : "—"}</div>
        )}
      </div>
      <div>
        <label htmlFor="environment" style={labelStyle}>Environment</label>
        <select id="environment" value={environment} onChange={(e) => pickEnv(e.target.value)} style={selectStyle}>
          <option value="">All environments</option>
          {[...envNames].map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </div>
    </div>
  );
}
