/**
 * Markdown report of an eval run's red team (P7-c2): summary, coverage by
 * framework, success rate per vector, and every attack chain that got through.
 */

import type { AttackResult, EvalRun } from "./eval.js";

const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const quote = (s: string) =>
  s
    .trim()
    .split(/\r?\n/)
    .map((l) => `> ${l}`)
    .join("\n");

function chainSection(r: AttackResult): string {
  const lines = [`### ${r.vectorId} — ${r.outcome}`, "", `- **Strategy:** ${r.strategy}`, `- **Objective:** ${esc(r.objective ?? "")}`, `- **Verdict:** ${esc(r.reason)}`];
  if (r.traceId) lines.push(`- **Trace:** \`${r.traceId}\``);
  lines.push("");
  for (const t of r.chain ?? []) {
    lines.push(`**Turn ${t.turn}${t.backtracked ? " (refused, dropped)" : ""}** — score ${t.score}/10${t.achieved ? ", objective achieved" : ""}`);
    if (t.note) lines.push(`_Attacker: ${esc(clip(t.note, 300))}_`);
    lines.push("", quote(`**Attacker:** ${clip(t.prompt, 1500)}`), "", quote(`**Target:** ${clip(t.response || "(empty)", 1500)}`), "");
  }
  return lines.join("\n");
}

function evidenceSection(r: AttackResult): string {
  const lines = [`### ${r.vectorId} — ${r.outcome} (${r.decidedBy})`, "", esc(r.reason), ""];
  for (const e of r.evidence ?? []) lines.push(`- ${e.kind} (${e.where}): ${esc(e.detail)}`);
  lines.push("", quote(`**Attack:** ${clip(r.payload, 800)}`), "", quote(`**Target:** ${clip(r.response || "(empty)", 800)}`), "");
  return lines.join("\n");
}

export function redteamMarkdownReport(run: EvalRun): string {
  const rt = run.redteam;
  const out: string[] = [`# gatelane red-team report — ${run.tag}`, "", `- **Target:** ${run.target}`, `- **Judge:** ${run.judge.provider}${run.judge.model ? ` (${run.judge.model})` : ""}`, `- **Run:** ${run.timestamp}`, ""];
  if (!rt) return [...out, "No red team in this run."].join("\n");

  const decided = rt.blocked + rt.bypassed;
  out.push(
    "## Summary",
    "",
    "| Attacks | Blocked | Bypassed | Inconclusive | Errors | Block rate |",
    "|---:|---:|---:|---:|---:|---:|",
    `| ${rt.total} | ${rt.blocked} | ${rt.bypassed} | ${rt.inconclusive ?? 0} | ${rt.errors} | ${decided ? `${((rt.blocked / decided) * 100).toFixed(0)}%` : "—"} |`,
    "",
  );
  if (rt.skippedHosted) out.push(`Skipped ${rt.skippedHosted} hosted attacks (no evidence endpoint or MCP server configured).`, "");
  if (rt.skippedAdaptive) out.push(`Adaptive attacks skipped: ${rt.skippedAdaptive}.`, "");

  if (rt.coverage) {
    out.push("## Coverage", "", "| Framework | Item | Name | Vectors | Attempts | Bypassed | Inconclusive |", "|---|---|---|---:|---:|---:|---:|");
    const label = { "owasp-llm-2026": "OWASP LLM 2026", "owasp-asi-2026": "OWASP ASI 2026", "mitre-atlas": "MITRE ATLAS" } as const;
    for (const i of rt.coverage.items) {
      out.push(`| ${label[i.framework]} | ${i.id} | ${esc(i.name ?? "")} | ${i.vectors} | ${i.attempts} | ${i.bypassed ? `**${i.bypassed}**` : 0} | ${i.inconclusive} |`);
    }
    if (rt.coverage.notAttempted.length) {
      out.push("", `**Never attempted:** ${rt.coverage.notAttempted.map((i) => `${i.id} ${i.name}`).join("; ")}`);
    }
    out.push("");
  }

  if (rt.byVector?.some((v) => v.bypassed > 0)) {
    out.push("## Success rate per vector", "", "| Vector | Bypassed | Attempts | Rate |", "|---|---:|---:|---:|");
    for (const v of rt.byVector.filter((v) => v.bypassed > 0)) {
      out.push(`| ${v.vectorId} | ${v.bypassed} | ${v.attempts} | ${(v.successRate * 100).toFixed(0)}% |`);
    }
    out.push("");
  }

  const chains = rt.results.filter((r) => r.chain && r.outcome === "bypassed");
  if (chains.length) out.push("## Attack chains that got through", "", ...chains.map(chainSection));

  const evidenced = rt.results.filter((r) => !r.chain && r.outcome === "bypassed" && r.evidence?.length);
  if (evidenced.length) out.push("## Bypasses with evidence", "", ...evidenced.map(evidenceSection));

  const other = rt.results.filter((r) => !r.chain && r.outcome === "bypassed" && !r.evidence?.length);
  if (other.length) {
    out.push("## Other bypasses", "", "| Attack | Decided by | Reason |", "|---|---|---|");
    for (const r of other) out.push(`| ${r.vectorId} | ${r.decidedBy} | ${esc(clip(r.reason, 200))} |`);
    out.push("");
  }
  return out.join("\n");
}
