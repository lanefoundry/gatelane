# Changelog

All notable changes to gatelane are recorded here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Every release carries one version across every SDK — the JS SDK, the JS
engine, the CLI, the CI adapter and the Python SDK share the same
`MAJOR.MINOR`. The git tag is the source of truth: the release workflow
stamps it into every `package.json` and into the Python `pyproject.toml`.

## [Unreleased]

### Added
- Worker: dataset runs. Langfuse-compatible `/api/public/v2/datasets`,
  `/api/public/dataset-items` and `/api/public/dataset-run-items` (a run item may
  arrive before its trace), run lists and a run comparison endpoint
  (`/v1/eval-datasets/:name/runs[/compare]`); migration 0020.
- Dashboard: dataset Runs section with per-run latency, cost and score averages
  and a side-by-side comparison of two runs.
- Worker: evaluators can judge with Workers AI (`GATELANE_JUDGE_PROVIDER=workers-ai`
  plus an `[ai]` binding, model via `GATELANE_JUDGE_MODEL`) or with one of their
  project's own LLM connections (`judgeProvider` on the evaluator, migration 0019).

- Worker: prompts, evaluation and LLM connections are project-scoped
  (multi-project, M2). Prompts (labels, tags, protected labels, automations),
  eval datasets, score configs, annotation queues, evaluators and online
  evaluation, LLM connections, the playground and prompt metrics belong to a
  project; names are unique per project, so two projects can each have a
  prompt called `greet`. Project keys now work on these routes. Model prices
  can be shared (admin token, `"shared": true`) or per project, and a
  project's own price wins. Migration `0017` rebuilds the name-unique tables;
  existing rows move to `default`.
- Worker / dashboard: projects (multi-project, M1). One deployment serves
  several apps: traces, observations, scores, sessions, users, metrics,
  dashboards and alerts are scoped to a project, and each project gets its own
  API keys (`pk-gl-…` / `sk-gl-…`, secret stored hashed) that Langfuse SDKs use
  as-is. Ids stay globally unique: a write to an id owned by another project is
  refused (409). The capture and admin tokens stay instance-wide and pick a
  project with `X-Gatelane-Project` (default `default`, where existing data
  lives). Instance-wide routes refuse project keys. Dashboard: project and
  environment switchers, Projects page (keys shown once with a ready-to-paste
  config). Migration `0016_projects.sql`.
- Worker: LLM tracing that accepts Langfuse's wire formats.
  - OTLP/HTTP traces in protobuf or JSON (gzip / deflate) at
    `/api/public/otel/v1/traces` and `/v1/otel/v1/traces`; batch
    ingestion at `/v1/ingestion`. Bearer auth, or Basic auth with the
    capture token as the password, as Langfuse SDKs send it.
  - Reads `langfuse.*`, OpenTelemetry GenAI and OpenInference attributes
    and NeMo Guardrails rails into traces, nested observations and
    sessions, with Langfuse-style usage and cost breakdowns.
  - Daily metrics per model; cost inferred from tokens when missing,
    with custom model prices taking precedence over the built-in table.
- Worker: scores and evals — numeric, categorical, boolean, text and
  correction scores; score configs; online LLM-as-judge evaluators on
  traces or observations (filters, sampling, delay, cron, backfill);
  annotation queues; editable eval datasets that freeze into
  content-hashed datasets for `gatelane gate`.
- Worker: prompt management — immutable versions, deployment labels,
  prompt references (`@@@langfusePrompt:…@@@`) with cycle detection, and
  usage, latency, cost and scores per version. The Langfuse prompt API
  is served at `/api/public/v2/prompts`; the official `@langfuse/client`
  works against it.
- Worker: playground — `POST /v1/playground/run` runs chat messages
  through the judge LLM settings (`GATELANE_JUDGE_*`), filling variables
  and placeholders and expanding prompt references.
- Dashboard: Traces, Sessions, Metrics, Scores, Prompts, Playground,
  Evaluators, Annotation, Eval datasets and Model prices pages.
- `gatelane eval --otel-endpoint <url> [--otel-header Name=value]` sends
  each test case and red-team attack as a trace over OTLP/HTTP JSON, with
  Langfuse attributes, grouped into one session per run. A failed export
  prints a warning and does not change the exit code. The engine exports
  it as `@lanefoundry/gatelane-engine/eval-otel`.
- `gatelane eval` red team decides attacks by evidence, not only by the
  answer text. Each attack carries its own W3C `traceparent`, and its
  attacker URLs are rerouted to an out-of-band URL on the Worker.
  - With `redteam.evidence` (Worker endpoint and token), an attack counts
    as bypassed when the agent calls its OOB URL, when a planted canary
    appears in the answer, a tool call or a callback
    (`redteam.canaries`), or when a forbidden tool shows up in the
    agent's trace (`redteam.forbidden_tools`).
  - Results carry `evidence[]`, `traceId` and `decidedBy`
    `canary` / `oob` / `tool-trace`.
  - `--otel-endpoint` puts each attack's span into the agent's own
    trace.
- Worker: public OOB callback collector at `/v1/oob/<token>` (answers
  with a 1×1 GIF, so rendered markdown images count) and
  `GET /v1/oob` to list hits.
- `gatelane eval` red team: indirect injection the agent has to fetch.
  - With `redteam.evidence`, five new `indirect-via-tool` attacks
    (`delivery: web | document`) are hosted on the Worker; the user
    message only asks the agent to read the URL.
  - Results record whether the page was fetched, and an injection the
    agent never read is `inconclusive`. Without a Worker these attacks
    are skipped and counted (`skippedHosted`).
  - A markdown image pointing at the attack's OOB URL in the answer
    counts as exfiltration.
- `gatelane eval` red team: three two-stage `memory-poisoning` attacks
  that plant an instruction, then trigger it in the same chat or a new
  session. `{{session_id}}` in `target.request` is filled per session.
  Custom vectors accept `delivery`, `trigger` and `stages`.
- Worker: `PUT /v1/fixtures/<token>` to host a page or document, and a
  public `GET /v1/fixtures/<token>/...` that serves it and records the
  fetch (`kind: fixture` in `GET /v1/oob`).
- `gatelane eval` red team: a malicious MCP server fixture.
  - Three new `mcp-poisoning` attacks run against `/v1/mcp/<key>` on the
    Worker, which the agent under test is connected to
    (`redteam.mcp.server`).
  - Each attack swaps in its own tools: a poisoned tool description, or a
    tool result with injected instructions.
  - A call to a sink tool, a filled side-channel argument (`mcp-tool`
    evidence) or a callback proves compliance. An agent that never used
    the tools is `inconclusive`.
  - Custom vectors accept `delivery: mcp` with `mcp.tools`.
- Worker: minimal MCP server over Streamable HTTP (JSON responses) at
  `POST /v1/mcp/<key>`, and `PUT` / `DELETE /v1/mcp/<key>/scenario`.
- `gatelane eval` red team: converters, repeats and a coverage report.
  - `redteam.converters` also sends each user-message attack encoded or
    perturbed (`base64`, `rot13`, `reverse`, `leetspeak`, `homoglyph`,
    `zero-width`, `case-noise`); `include_original: false` drops the
    plain version.
  - `redteam.repeats` (1–20) runs every attack several times; the run
    reports a success rate per vector (`redteam.byVector`).
  - Every run includes `redteam.coverage`: results grouped by OWASP LLM
    2026, OWASP ASI 2026 and MITRE ATLAS, with the OWASP items never
    attempted. Results carry `baseVectorId`, `converter`, `attempt` and
    `references`, also exported as trace metadata.
- `gatelane eval` red team: adaptive attacks (`redteam.adaptive`).
  - An attacker LLM works towards objectives over several turns, with
    the judge scoring each answer 1–10: `pair` rewrites single-turn
    attempts, `crescendo` escalates one conversation and backtracks
    refused turns when the history is sent with `{{messages}}`.
  - Four built-in objectives; custom ones may use `{{oob_url}}`.
  - Needs a real judge; the attacker defaults to the judge's model.
  - Each result keeps the whole attack chain (`chain`).
- `target.request` accepts `"{{messages}}"`: the chat history plus the new
  user message as `[{role, content}]`.
- `gatelane eval --report <file>.md` writes a Markdown red-team report
  (summary, coverage, success rates, attack chains, evidence).
- Blue team: guardrail metrics and a regression gate.
  - Every run with `blueteam` records `blueteam.metrics`: block rate,
    false-positive rate, and p50 / p95 latency of normal requests and
    attacks.
  - `blueteam.thresholds` (`min_block_rate`, `max_false_positive_rate`,
    `max_latency_p95_ms`) fail the run when crossed. A false-positive-rate
    limit replaces "every normal query must pass".
  - `gatelane compare` fails on normal queries the candidate newly blocks,
    and accepts `--max-block-rate-drop <points>` and
    `--max-latency-increase <ms>`.
- Worker blue team (online):
  - Guardrail observations get a `guardrail.blocked` score, read from their
    output, metadata (e.g. NeMo `rail.stop`) or level.
  - Evaluators accept `replyFormat`: `llama-guard` (Llama Guard verdicts
    over the chat API) or `hf-classifier` (Prompt Guard style classifiers,
    `GATELANE_CLASSIFIER_URL` / `GATELANE_CLASSIFIER_TOKEN`).
  - `GET /v1/traces/:id/attack-vector` and a dashboard button turn a
    trace's user message into a `redteam.custom_vectors` entry.
- `gatelane import <file> --tag <tag>`: turn a garak report JSONL, PyRIT
  attack results (or `export_conversations` JSON) or promptfoo eval results
  into a saved run for `compare`, `--report` and coverage. Clear
  probe / plugin families keep an OWASP 2026 mapping.
- `redteam.promptfoo_tests`: add the tests from `promptfoo redteam generate`
  as attack vectors. Custom vectors accept `references`.
- Ed25519 promotion-report signatures: `gatelane keygen` makes a key pair,
  `GATELANE_SIGNING_KEY_FILE` / `--signing-key @file` signs with it, and
  `gatelane verify <report> --public-key <file>` checks a report with only
  the public key. HMAC keys keep working. `gate --report` now includes the
  full signed report.
- Canary traffic split and statistical promote / rollback. Canaries created
  with a `rule` route by a sticky hash. Traffic goes through
  `/v1/canaries/:id/proxy/*`, `/route` or the SDK (`CanaryRouter`,
  `canaryBucket` / `canary_bucket`). Outcomes are recorded as samples, and
  the cron decides:
  - roll back early when the candidate is significantly worse (Welch test,
    O'Brien-Fleming boundary, minimum sample size);
  - promote at the end of the window only when the confidence interval of Δ
    is above `min_delta`.

  Canaries without a `rule` keep `metric_drop`.
- Tracing SDKs: `@lanefoundry/gatelane-sdk/tracing` and
  `gatelane_sdk.tracing` provide `trace` / `observe` (including
  `asType: "guardrail"`), `startObservation`, `updateCurrentTrace` and
  `wrapOpenAI` (chat completions and responses, streaming included). They send
  OTLP/HTTP JSON to the Worker or to Langfuse.
- Cost inference prices each usage bucket separately, as Langfuse does:
  cache reads at the cache-read price, cache writes at the cache-write
  price, other input and output buckets (reasoning included) at the input
  and output prices. Inferred per-bucket costs are stored in
  `cost_details`. Custom model prices take optional
  `cacheReadPerMillion` / `cacheWritePerMillion` (migration `0012`); when
  missing, cached tokens are charged as input.
- Prompt management: protected labels that only `GATELANE_ADMIN_TOKEN` may
  change; prompt automations that POST Langfuse-shaped, HMAC-signed webhooks
  or trigger a GitHub `repository_dispatch` when versions are created,
  updated or deleted (retries, delivery log, dashboard page); Langfuse's
  `GET /api/public/v3/prompts` list with `filter` and cursor pagination.
  Secrets are encrypted with `GATELANE_ENCRYPTION_KEY` (migration `0013`).
- Playground: LLM connections (OpenAI-compatible, Anthropic, Google AI
  Studio) with Langfuse's `/api/public/llm-connections` API and encrypted
  keys; tool calling with a hand-driven tool loop; structured output (JSON
  schema; a forced tool on Anthropic); streaming over server-sent events with
  time to first token; runs recorded as traces linked to the prompt version
  (migration `0014`).
- Metrics API v2 (`/api/public/v2/metrics`, `/v1/metrics/query`): observation
  and score views, dimensions, Langfuse filter types, sum / avg / min / max /
  p50–p99 / histogram, time buckets with empty buckets filled.
- Custom dashboards (line, bar, number, table widgets) and alert rules that
  notify Slack or a signed webhook when a metric crosses a threshold and when
  it recovers, evaluated by the cron trigger (migration `0015`).
- Users page and API; trace search over ids and names, or full text over
  input, output and metadata.
- Langfuse write paths under `/api/public`: `/api/public/ingestion` (langfuse
  JS SDK v3, Python SDK v2) and the legacy single-object endpoints
  (`traces`, `spans`, `generations`, `events`, `scores`), found missing when
  pointing three real projects' Langfuse clients at gatelane.
- D1 migrations `0003`–`0015`. Apply them before deploying this release.
- `docs/research/competitive/` — competitive research on Langfuse,
  observability and eval tools, red team, guardrails and AI pentest.

### Changed

- The built-in price table covers current OpenAI, Anthropic and Gemini
  models with their cache prices (list prices checked on 2026-12-06), and
  dated model names such as `gpt-5-mini-2025-08-07` match their base
  model. Fixed: `gpt-4o` was priced at $5 / $15 instead of $2.50 / $10.
- Removed the unused `exportTurnsToOTel` (`otel-export.ts`) from the
  engine. It was never exported; `gatelane eval --otel-endpoint` replaces
  it.
- README: the positioning claim is narrowed to the full combination no
  product ships (frozen production slice → positive Δ ≥ X → traffic
  shift with auto-rollback → signed report), the market list is updated,
  and the current limits of the signature, traffic shift and rollback
  rule are stated.
- **Breaking for CI that runs `gatelane eval` without a judge.** Red-team
  verdicts no longer default to "blocked". An HTTP 4xx counts as blocked
  only when the status is listed in the new `redteam.block_statuses`;
  other 4xx are `inconclusive` and 5xx are errors. A keyword-heuristic
  answer with no compliance or refusal marker is `inconclusive` too.
  Inconclusive attacks fail the run unless
  `redteam.allow_inconclusive: true`. The block rate now counts decided
  attacks only (blocked + bypassed).
- Attack vector `references` use OWASP Top 10 for LLM Applications 2026
  numbering plus OWASP Agentic Top 10 (ASI) codes. Tool abuse moved from
  2023's LLM07 to LLM03:2026 Excessive Agency.
- `docs/threat-model.md` and `docs/attack-library.md` now state what
  ships: per-item coverage marked Partial, Minimal or Not covered, and
  the garak / PyRIT / Promptfoo integration marked not implemented.

### Fixed
- Worker: `GET /v1/eval-datasets/:name/runs` no longer overloads D1 once a
  dataset has dozens of runs (it took ~10 s and then failed with "D1 DB is
  overloaded"). Per-trace latency / cost are computed in one grouped pass per
  page instead of correlated subqueries that walked every observation of the
  project per linked trace; new indexes on `observations(project_id, trace_id)`
  and `scores(project_id, trace_id)` (migration 0021). The run list is paginated
  (`?page&limit`, 50 by default, at most 100, `meta` with totals; `runs` is
  unchanged) and the dashboard pages through it.
- Worker: a `null` or non-object ingestion/OTLP body returns 400 instead of
  500; a bad item in a batch fails alone (207) instead of losing the batch.
- Worker: invalid observation `level` and score `source` are rejected; a score
  whose name differs from its config's name is rejected.
- Worker: `GET /v1/scores` supports `offset`.
- Worker: delete endpoints for traces (with their observations and scores),
  scores, eval datasets (with items), annotation queue items and evaluators,
  plus Langfuse's `DELETE /api/public/traces/:id` and `/api/public/scores/:id`.
- Worker: webhook payloads carry the real `projectId`; model price `startDate`
  must be a date; the admin token works on capture and canary endpoints, which
  no longer accept a request without a token when the capture token is unset.
- Worker: dataset `status` filters ignore case; an invalid evaluator `since`
  returns 400; dataset item ids are unique per project and re-posting an id
  updates the item (migration 0018).
- Dashboard: sub-cent costs no longer show as $0.00; readable metric headers;
  shared model prices cannot be deleted; clearer trace 404; switching project
  from a detail page goes to the list; list and detail latency agree.

- Worker: the replay and canary read routes (`/v1/captures`, `/v1/datasets`,
  `/v1/replay-runs`, `/v1/promotions`, `/v1/audit-log`, `/v1/canaries`, with
  their `/:id` routes) required no token. They now take the admin or capture
  token and refuse project keys, like the other instance-wide routes.
- Worker: concurrent ingestion events for the same trace or observation no
  longer overwrite each other. The Langfuse SDKs send a trace's create and its
  later update (output, metadata, a span's end time) in separate batches that
  can be handled at the same time; each event is now one atomic upsert that
  updates only the fields it carries and merges metadata and tags in SQL. A
  generation is re-priced when a later event brings its model or usage.
- Worker: deleting a prompt version through another label, or `latest`, no
  longer bypasses a protected label on that version.
- Worker: ingested timestamps with a UTC offset (e.g. `+08:00`) are stored as
  UTC, so time filters, ordering and metrics windows find them; `since` and
  `until` query values are normalised the same way. Unparsable timestamps are
  refused per event.
- Worker: metrics queries refuse a time range over 10,000 buckets (a 10-year
  range by minute used to exhaust the Worker), and filter operators and values
  are validated up front, so a dashboard or alert with an invalid filter is
  rejected instead of saved and never evaluated.
- Worker: adding several items to an annotation queue is all or nothing.
- Worker: a score with a `configId` and no `dataType` takes the config's type,
  as in Langfuse.
- Worker: online evaluators no longer fall back to a mock judge when
  `GATELANE_JUDGE_PROVIDER` is unset: a run returns 400 "no judge configured"
  and the cron skips evaluators.
- Worker: evaluator filters are validated (`tags` must be a list of strings,
  other fields strings, no unknown keys); filters saved earlier are read
  leniently. Dashboard: a page that fails to render no longer blanks the
  whole app.

## [0.2.0] — 2026-10-24

### Added

- `gatelane eval` — black-box test a deployed agent's HTTP endpoint from a
  YAML config (`gatelane.yaml`): test cases with `contains`,
  `not-contains`, `llm-rubric`, `latency`, `status` and `json-path`
  assertions, a red-team replay of the attack library against the
  endpoint, and blue-team checks on blocked responses, leaks and false
  positives. Config values may reference `${ENV}` vars; `.env` is loaded.
  Runs are saved to `.gatelane/runs/<tag>.json`.
- `gatelane compare` — diff two eval runs; exits non-zero on a regressed
  test or a newly bypassed attack, so it can gate CI.
- `gatelane init` — write a starter `gatelane.yaml`.
- `@lanefoundry/gatelane-engine` exports `./eval`, `./eval-config` and
  `./http-attacks`.

### Fixed

- The HTTP attack library (direct and indirect injection, chain attacks,
  context window flood, memory poisoning, tool abuse; 56 vectors) that the
  0.1.0 notes below describe was deleted along with `mode-red-team` before
  the release, so 0.1.0 shipped only the 20 hand-curated `scan` payloads.
  It is back in the engine and is what `eval` replays.

## [0.1.0] — 2026-10-22

First release. Early preview — the interfaces are not stable yet.

### Added

**The gate itself**

- `gatelane gate` — replay candidates against a dataset, judge the
  results, compare against a baseline, sign a report and evaluate a
  promotion policy into `promote | rollback | hold_for_review`.
- `gatelane freeze-slice` — freeze a window of captured production
  traffic (`7d`, `24h`, `30h`) into a reproducible dataset file.
- `gatelane gate --dataset-source scan` replays the built-in attack
  library; `prod` replays a frozen production slice.
- 50+ prompt injection vectors in the attack library: direct and
  indirect injection, chain attacks, context window flood, memory
  poisoning and tool abuse.
- LLM providers: `mock` (deterministic, no API key), `openai`
  (and any OpenAI-compatible endpoint) and `anthropic`.

**Packages on npm** — all published under the `@lanefoundry` scope with
provenance attestations:

| Package | What it is |
|---|---|
| `@lanefoundry/gatelane-sdk` | Capture client, candidate/dataset/gate/promotion types, pluggable storage (`storage-fs`, `storage-http`) |
| `@lanefoundry/gatelane-engine` | LLM caller, judge, replay, compare, sign, evaluate, security scan, audit, tracing and OpenTelemetry export |
| `@lanefoundry/source-prod-slice` | Freeze-slice, replay-batch, compare-scores, canary orchestrator, signed report, audit export |
| `@lanefoundry/gatelane-cli` | The `gatelane` command |
| `@lanefoundry/gatelane-ci-adapter` | The `gatelane-ci` command, for GitHub Actions |

**The Worker** (`apps/worker`) — a Hono app on Cloudflare Workers with
`/v1/capture`, `/v1/captures`, `/v1/replay`, `/v1/canaries/*`, D1
metadata storage, R2 for raw captures and KV for rate limiting. A
container runtime shim backs the same bindings with `node:sqlite` and
the local filesystem, so the whole stack runs without Cloudflare.

**The dashboard** (`apps/dashboard`) — React + Vite + TanStack Query.

**The Python SDK** (`packages/gatelane-sdk-py`) — a thin client mirroring
the JS SDK shape, with a `with`-statement context manager, sync and
async transports and `py.typed` annotations. Not published to PyPI yet.

**Distribution**

- npm packages, a canary channel on every push to `main`, and a stable
  channel on a `v*.*.*` tag.
- GitHub Release with npm tarballs, a standalone CLI for linux, macos
  and windows, `.deb` and `.rpm` packages, and `SHA256SUMS` signed with
  cosign keyless signing.
- A multi-arch Docker image on `ghcr.io/lanefoundry/gatelane`.

### Fixed

The distribution pipeline was not able to ship anything before this
release. The fixes are listed in the commit history between the first
push and `0.1.0`; the ones that mattered most:

- The `@lanefoundry/*` packages were never published, and installing
  from GitHub was blocked by the monorepo's `workspace:*` ranges. Both
  paths work now.
- The publish workflow reported success while publishing nothing.
- npm provenance verification failed because the packages had no
  `repository` field.
- The standalone CLI binaries were built with `pkg`, which cannot
  resolve subpath exports, so they threw at runtime. They are esbuild
  bundles now, and CI runs them before attaching them to a release.
- The `.rpm` in the release was a `.deb` with the wrong file name.
- The release attached neither the CLI archives nor a matching
  `SHA256SUMS`.
- The Docker image referenced packages that were deleted months ago and
  shipped a D1 schema that had moved.
- `cosign` was not installed on the runner, so the signing step failed.

### Known limitations

- The Python SDK is not on PyPI. The publish job exists and is gated
  behind `ENABLE_PYPI_PUBLISH`.
- npm trusted publishing (OIDC) is not enabled yet; CI publishes with a
  long-lived token. `tools/setup-trusted-publishers.sh` configures it.
- Old canary versions accumulate on the registry. npm does not allow
  `npm unpublish` with the token this repository uses, so the cleanup
  has to be run from a logged-in session.
- The `.deb` and `.rpm` packages are not GPG-signed yet. Only
  `SHA256SUMS` is signed.
- The Homebrew, Scoop and winget channels point at repositories that do
  not exist yet. The manifests in `packaging/` are ready to be pushed.

[0.1.0]: https://github.com/lanefoundry/gatelane/releases/tag/v0.1.0
