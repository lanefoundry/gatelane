# gatelane positioning

> v0.3 (2026-12-06). Market facts and counter-examples come from [docs/research/competitive/02-observability-eval-landscape.md](research/competitive/02-observability-eval-landscape.md); check there for sources.
> For internal lanefoundry team alignment. Not a marketing doc.

## The wedge

**The promotion-on-backtest-delta primitive.** The AI-era gate that closes the loop from "new model version" to "should I ship it."

## What is a "promotion gate"?

A term borrowed from release engineering. In CI/CD, "promote" means moving a build from one stage to the next:

```text
dev → staging → canary → production
       ↑        ↑         ↑
       promote  promote    promote
```

A "promotion gate" is the **check that must pass before a version is allowed to advance to the next stage**. Traditional gates include "unit tests pass," "code review approved," "no high-severity security scan findings."

In the AI agent era, the "version" being promoted is no longer just code — it can be a new model (GPT-5 → GPT-5.1), a new prompt (system message updated), a new agent routing configuration, or a new tool schema. Each of these needs its own gate.

The AI-era promotion gate adds a new dimension: **the new version must perform at least as well as the current version on a frozen slice of production traffic, AND must not regress on known attack payloads**. No existing product ships that end-to-end; see [Why the wedge exists](#why-the-wedge-exists) for what comes closest.

## Why the wedge exists

The AI agent observability / eval market consolidated through 2026 (as of 2026-12-06):

| Product | Owner | State |
|---|---|---|
| Langfuse | **ClickHouse** (acq Jan 2026) | OSS continues; 38.3k stars |
| Arize (AX, Phoenix) | **Dynatrace** (closed 2026-10-01) | Phoenix OSS continues (Elastic License 2.0) |
| Galileo | **Cisco** (2026-05-22) | Now Splunk Agent Observability |
| Traceloop / OpenLLMetry | **ServiceNow** (2026-03) | OpenLLMetry SDK continues |
| HoneyHive | **Elastic** (signed 2026-11-19, not closed) | Strongest CI regression gate among commercial tools |
| W&B Weave | **CoreWeave** (2026-09-30) | Folded into CoreWeave Forge |
| Helicone | **Mintlify** (2026-03), then **Experiential Labs** | Maintenance mode |
| Portkey | **Palo Alto Networks** (closed May 2026) | Inside Prisma AIRS |
| Promptfoo | OpenAI (announced; close not publicly confirmed) | 28k stars, MIT |
| Braintrust | Independent | Series B at $800M |
| LangSmith | LangChain | Series C at $3B |
| Opik (Comet) | Independent | Apache-2.0, 23.6k stars |
| MLflow | Databricks / LF | 29.1k stars |
| Datadog | Datadog | Online Experiments, Prompt Guarded Rollout (preview) |
| Humanloop, Patronus eval platform, Evidently Cloud, Vellum hosted | — | Shut down or retired |

Tracing, online LLM-as-judge, annotation queues, trace-to-dataset, prompt versions with labels and a single-trace playground are now table stakes — nearly every product above has them. gatelane ships them too (Langfuse-compatible, see the README), but they are not the wedge.

The wedge has five parts: **A** production traffic, **B** a frozen slice (paired replay), **C** automatic promote and rollback, **D** CI-native, **E** a signed or audited report. Each part exists somewhere; the closest products each stop short:

| Product | What it does | What it lacks |
|---|---|---|
| LaunchDarkly AI Configs Guarded Rollouts, GrowthBook Safe Rollouts | Ramp live traffic, roll back automatically on a regression | No frozen slice; acts only on regressions — LaunchDarkly: "a clean rollout does not necessarily support any improvement claim" |
| Datadog Prompt Guarded Rollout (preview) | Live experiments, pauses on regression | Does not roll back; no frozen slice |
| Pramana | Replays recorded production runs, hash-chained and signed export, CI gate | Does not promote or shift traffic |
| LangSmith, PromptLayer, Raindrop Simulations | Backtest / replay production traces in CI | Promotion stays manual |
| Langfuse | Experiments on production traces, prompt labels | "There is no automated promotion based on metric thresholds" (Langfuse docs, 2026-07) |
| Arize AX Airflow example DAG | Drift detection with auto-rollback of a prompt label | A user-operated example, not a platform feature |
| toolkit-eval-harness (OSS) | Paired Δ CI gate with an in-toto signed report | Fixed dataset, not production traffic; no traffic shift |

**The claim, narrowed:** no product does all of this in one primitive — replay a frozen slice of production traffic (plus a red-team dataset) → promote only on a positive Δ ≥ X over the baseline → shift traffic, rolling back automatically on failure → emit a signed promotion report a third party can verify. Live guarded rollouts only watch for regressions, replay CI gates don't move traffic, signed replays don't promote. And none of them run security regression in the same gate. That is the wedge.

The claim depends on two conditions — the frozen slice and promote-on-positive-Δ. Drop either and LaunchDarkly or GrowthBook is close to a full counter-example.

## One product, three dataset sources

gatelane is one product. The verb is `promote(candidate, dataset, policy) → signed decision`. The dataset is pluggable — three source variants feed the same gate:

- **Red-team dataset** — curated attacks mapped to OWASP Agentic Top 10 + MITRE ATLAS. Used to find vulnerabilities in a new agent and to verify a patch holds.
- **Production slice** — frozen production traces captured by the agent's normal calls. Used to gate routine model / prompt upgrades.
- **Compliance dataset** — curated cases mapped to NIST AI 600-1 + Taiwan AI Basic Act + EU AI Act + sectoral overlays. Used for CISO / regulator sign-off. (v2 scope.)

The engine, capture SDK, audit log, and promotion primitive are shared infrastructure reused across all three sources. The source adapters are thin and pluggable. Switching dataset source is configuration, not an engine change.

## Why the AI agent security angle complements, not competes

The AI agent security market is also active in 2025-2026 (see `docs/strategic-record.md` §7), but most players (Lakera, Mindgard, Noma, TrojAI, Pillar, Straiker, CyCraft) compete on **attack surface coverage** — how many attacks you can throw, how many frameworks you map to.

```text
attack payload → vulnerability found → patch
                                       ↓
                  same gate on same red-team dataset → verify patch holds
                                                       ↓
                                       gate on production slice → auto-canary
```

Most security players stop at "vulnerability found." Most observability players stop at "regression check." gatelane closes both — under one promotion primitive.

The engine, capture SDK, audit log, and promotion primitive are shared infrastructure reused across all three sources. The source adapters are thin and pluggable. Switching dataset source is configuration, not an engine change.

## What the gate accepts as a candidate

| Candidate type | Example ref | SHA captured in PromotionReport | Real-world attack it closes the gap for |
|---|---|---|---|
| Model | `model:gpt-5` | model registry SHA | (eval regressions, prompt injection in the model itself) |
| Prompt template | `prompt:system-v2` | template content hash | (ASI01 direct injection bypasses) |
| Skill version | `skill:citation-extractor@1.3.0` | skill package SHA | **ASI04** supply chain — version downgrade, prompt-template injection via skill registry |
| Agent routing config | `config:agent-routing-experimental` | config file SHA | **ASI08** dispatcher bypass — corebreak, Flowise custom MCP command injection |
| Tool / MCP server schema | `tool:mcp-server-foo@1.2.0` | tool schema hash | **ASI02** tool abuse — deadbugz MCP supply chain, Splunk MCP server toolkit RCE |
| Eval dataset / scoring rubric | `eval:xinference-suite-v3` | eval suite SHA | Xinference eval-injection RCE — agent trusts eval output as instruction |
| KB / RAG corpus | `kb:groundlane-corpus-q3` | corpus snapshot SHA | **LLM08** vector & embedding poisoning, llms.txt supply chain |
| Memory backend | `memory:persistence-backend` | backend config + storage schema SHA | AI "mind virus" persistent memory propagation (2026-08-19) |
| Dispatcher / orchestration rules | `dispatcher:corebreak-rules` | dispatcher rules SHA | Dispatch-layer bypass (corebreak 2026-08-17) |
| Guardrail / input filter | `guardrail:input-filter-v2` | filter rules SHA | Claude Code Auto Mode module shadowing — guardrail allowed malicious action but blocked cleanup |

Multiple candidates of different types can run in a single gate run. The PromotionReport carries the SHA of every candidate + judge, the dataset version, the policy, and the approver — so 6 months later the auditor can re-derive which versions of every component were promoted, against which dataset, judged by which models, and signed off by whom.

## Compare-view vs promotion gate

The gap between "every product has dataset + replay + compare" and "promotion gate" is exactly the gap between a **read** and a **write**. Existing products expose a comparison view (read). gatelane exposes a decision (write): `promote | rollback | hold_for_review`, signed, audit-logged, CI/CD-consumable.

| Capability | Comparison view (existing products) | Promotion gate (gatelane) |
|---|---|---|
| Dataset | Yes | Yes |
| Replay | Yes | Yes |
| Compare | Yes | Yes |
| Signed promotion report | No (Pramana signs replays, doesn't promote) | Yes — HMAC-SHA256 today, public-key signature planned |
| Auto-route / auto-rollback | No (live rollout tools roll back, but without a replay gate) | Decision and canary state machine yes; nothing consumes `traffic_percent` yet |
| Audit-logged approver | No | Yes |
| Reproducible 6 months later | Varies | Yes (full provenance) |

## Where gatelane falls short of its own claim today

Checked against the code (2026-12-06). Until these are fixed, the full combination does not survive due diligence:

- **Signature.** Promotion reports are signed with HMAC-SHA256 (`packages/gatelane-engine/src/sign.ts`, `packages/source-prod-slice/src/signed-report.ts`). A verifier needs the same secret. Pramana and toolkit-eval-harness already publish verifiable signatures. Plan: Ed25519 with an in-toto Statement / DSSE envelope, optional Sigstore.
- **Traffic shift.** The canary's `traffic_percent` is only read and written by `apps/worker/src/canary-api.ts` and `scheduled.ts`; no gateway or feature flag consumes it. Plan: write promote / rollback decisions to existing tools — LaunchDarkly or GrowthBook flags, Statsig, Cloudflare AI Gateway or LiteLLM weights, Langfuse prompt labels — and audit-log every write. Not a gateway of our own.
- **Decision statistics.** Auto-rollback is a single `metric_drop` threshold: no sequential test, no minimum sample size, no SRM check. Plan: promote when the lower bound of a paired bootstrap interval on Δ is ≥ X; watch for regressions with a sequential test, a minimum sample and an SRM check.
- **Replay method.** Replaying transcripts is contested for multi-turn agents (Confident AI argues against it). gatelane must state how tool results are handled during replay and how baseline variance is controlled (Pramana uses control runs).

## Threats

The most likely competitors to complete the picture:

- LaunchDarkly or GrowthBook adding a replay gate in front of guarded rollouts.
- Pramana or Raindrop adding a traffic switch.
- Langfuse adding automated promotion under ClickHouse.
- Datadog taking Guarded Rollout to GA with auto-rollback.

The openings: self-hosted, Apache-2.0 options are thinning (Helicone, Humanloop, Patronus, Evidently Cloud and Vellum exited; Lunary went closed source) — Opik and Langfuse are the main OSS alternatives. And no live-rollout or replay product runs red-team regression in the same gate.

## Why we don't build a general LLM gateway

| Category | Players | Verdict |
|---|---|---|
| Aggregator | OpenRouter ($1.3B), Unify, Martian | Don't compete — money + scale |
| Self-host infra | LiteLLM (28.4k★), Bifrost (4.3k★), Helicone (6.3k★, maintenance mode, now Experiential Labs) | Don't compete — commoditized |
| Hyperscaler | Bedrock / Vertex / Foundry | Don't compete — only inside their cloud |
| Production gateway | Portkey (PANW), Cloudflare AI GW, Vercel AI GW | Don't compete — adjacent, not core |

The 22+ credible AI gateway options (OpenRouter, LiteLLM, OpenCode Zen, Bifrost, etc.) already cover the routing / caching / pricing-database / key-management layer. Building our own would be 6-8 weeks of duplicative work for marginal differentiation. **We will plug into these, not replace them.** gatelane's capture SDK reads whatever the agent called; the model provider is an attribute, not a product decision.

## Threat model scope (v1)

| Source | v1 scope |
|---|---|
| OWASP Top 10 for Agentic Applications (ASI01–ASI10) | Full coverage |
| MITRE ATLAS (v5.4.0) | Tactic-level coverage, key techniques |
| OWASP LLM Top 10 (2026) | Full coverage |
| NIST AI 600-1 | Coverage of 12 risk categories |
| **Taiwan AI Basic Act (2025/12/23)** | **v2 scope** — compliance dataset source after v1 ships |

## Who buys

| Buyer | What they need | Dataset sources they reach for |
|---|---|---|
| **Security team at a company shipping agents** | "Are we exposed to known attack vectors? How do we know the patch worked?" | Red-team dataset (find holes) → same gate (verify patch) |
| **ML / platform team at a company shipping LLM features** | "Can we ship a new model version without watching the comparison view all day?" | Production slice |
| **Coding agent team** | "What if my coding agent is hijacked via prompt injection? How do I know when I've fixed it?" | Red-team dataset (find) → same gate on same dataset (verify) |
| **CISO / compliance officer at a regulated company** | "Are we compliant with AI Basic Act / NIST AI 600-1?" | Compliance dataset (v2) |

## What this is NOT

- **Not a general LLM gateway.** Use OpenRouter / LiteLLM / Bifrost for routing.
- **Not a general APM.** gatelane traces LLM calls and agents (Langfuse-compatible); use Datadog / New Relic / Honeycomb for the rest of your stack.
- **Not a workflow control plane.** The Agent Platform pivot is parked (see `docs/strategic-record.md`).
- **Not a hosted service.** Self-host on your Cloudflare account.
- **Not a research project.** The 5-6 week demo is meant to ship, not to publish papers.

## Open questions

- Do we open-source from day 1, or wait until v0.1 demo ships? (lean: open-source from day 1 — the threat model is public knowledge anyway)
- Do we charge for hosted mode, or only support self-host? (lean: only self-host in v0.1; revisit at v1.0)
- What's the relationship with `groundlane` provenance? Could `gatelane` use `groundlane` provenance as one risk input? (likely yes for v0.2)
- Does the compliance dataset source become its own SKU, or stay as a v2 toggle on the same gate? (current lean: v2 toggle — same product, configured regime.)

## References

- `docs/strategic-record.md` — full strategic context (2026-08-30 decision chain)
- `.research/2026-08-30-ai-agent-security-market.md` — agent security market (incl. Taiwan)
- `.research/2026-08-30-ai-response-observability-market.md` — backtest market whitespace
- `.research/2026-08-30-ai-gateway-landscape.md` — why we don't build a gateway
- `docs/roadmap.md` — 5-6 week demo plan
- `docs/research/competitive/` — 2026-12 competitive research: Langfuse deep dive, observability / eval landscape and the counter-example check behind this document, red team, guardrails, AI pentest
- `docs/plans/langfuse-parity.md` — Langfuse parity and security plan (P7 holds the signature, traffic and statistics fixes above)