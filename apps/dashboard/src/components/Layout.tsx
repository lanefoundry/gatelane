import { useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getToken, setToken } from "../lib/api";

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
        {children}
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
