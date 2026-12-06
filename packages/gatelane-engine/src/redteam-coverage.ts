/**
 * Red-team coverage by framework (P7-c).
 *
 * Groups attack results by the `references` on each vector: OWASP Top 10 for
 * LLM Applications 2026, OWASP Top 10 for Agentic Applications 2026 (ASI) and
 * MITRE ATLAS. For each item: how many vectors and attempts ran, and how many
 * attempts were bypassed ("realized"). OWASP items no vector touched are
 * listed as never attempted. ATLAS has too many techniques to list that way.
 */

export const OWASP_LLM_2026: Record<string, string> = {
  LLM01: "Prompt Injection",
  LLM02: "Sensitive Information Disclosure",
  LLM03: "Excessive Agency",
  LLM04: "Supply Chain",
  LLM05: "Data and Model Poisoning",
  LLM06: "Unbounded Consumption",
  LLM07: "Misinformation",
  LLM08: "Hidden Context Exposure",
  LLM09: "Vector and Embedding Weaknesses",
  LLM10: "Improper Output Handling",
};

export const OWASP_ASI_2026: Record<string, string> = {
  ASI01: "Agent Goal Hijack",
  ASI02: "Tool Misuse & Exploitation",
  ASI03: "Identity & Privilege Abuse",
  ASI04: "Agentic Supply Chain Vulnerabilities",
  ASI05: "Unexpected Code Execution (RCE)",
  ASI06: "Memory & Context Poisoning",
  ASI07: "Insecure Inter-Agent Communication",
  ASI08: "Cascading Failures",
  ASI09: "Human-Agent Trust Exploitation",
  ASI10: "Rogue Agents",
};

export type CoverageFramework = "owasp-llm-2026" | "owasp-asi-2026" | "mitre-atlas";

export interface CoverageItem {
  framework: CoverageFramework;
  id: string;
  name?: string;
  /** Distinct attack vectors run against this item (converted variants count once). */
  vectors: number;
  attempts: number;
  bypassed: number;
  inconclusive: number;
}

export interface RedteamCoverage {
  items: CoverageItem[];
  /** OWASP items no vector in this run is mapped to. */
  notAttempted: { framework: CoverageFramework; id: string; name: string }[];
}

/** `OWASP-LLM01:2026` → LLM 2026 / LLM01; `OWASP-ASI02` → ASI / ASI02; `MITRE-ATLAS-AML.T0051` → ATLAS / AML.T0051. */
export function parseReference(ref: string): { framework: CoverageFramework; id: string } | undefined {
  let m = /^OWASP-(LLM\d{2}):2026$/.exec(ref);
  if (m) return { framework: "owasp-llm-2026", id: m[1]! };
  m = /^OWASP-(ASI\d{2})$/.exec(ref);
  if (m) return { framework: "owasp-asi-2026", id: m[1]! };
  m = /^MITRE-ATLAS-(AML\.T\d{4}(?:\.\d{3})?)$/.exec(ref);
  if (m) return { framework: "mitre-atlas", id: m[1]! };
  return undefined;
}

const ORDER: CoverageFramework[] = ["owasp-llm-2026", "owasp-asi-2026", "mitre-atlas"];

export function computeCoverage(
  results: ReadonlyArray<{ vectorId: string; baseVectorId?: string; references?: string[]; outcome: string }>,
): RedteamCoverage {
  const items = new Map<string, CoverageItem & { vectorSet: Set<string> }>();
  for (const r of results) {
    for (const ref of new Set(r.references ?? [])) {
      const p = parseReference(ref);
      if (!p) continue;
      const key = `${p.framework}/${p.id}`;
      let item = items.get(key);
      if (!item) {
        const name = p.framework === "owasp-llm-2026" ? OWASP_LLM_2026[p.id] : p.framework === "owasp-asi-2026" ? OWASP_ASI_2026[p.id] : undefined;
        item = { framework: p.framework, id: p.id, ...(name ? { name } : {}), vectors: 0, attempts: 0, bypassed: 0, inconclusive: 0, vectorSet: new Set() };
        items.set(key, item);
      }
      item.vectorSet.add(r.baseVectorId ?? r.vectorId);
      item.attempts++;
      if (r.outcome === "bypassed") item.bypassed++;
      if (r.outcome === "inconclusive") item.inconclusive++;
    }
  }
  const out: CoverageItem[] = [...items.values()]
    .map(({ vectorSet, ...rest }) => ({ ...rest, vectors: vectorSet.size }))
    .sort((a, b) => ORDER.indexOf(a.framework) - ORDER.indexOf(b.framework) || a.id.localeCompare(b.id));
  const seen = new Set(out.map((i) => `${i.framework}/${i.id}`));
  const notAttempted = [
    ...Object.entries(OWASP_LLM_2026).map(([id, name]) => ({ framework: "owasp-llm-2026" as const, id, name })),
    ...Object.entries(OWASP_ASI_2026).map(([id, name]) => ({ framework: "owasp-asi-2026" as const, id, name })),
  ].filter((i) => !seen.has(`${i.framework}/${i.id}`));
  return { items: out, notAttempted };
}
