# gatelane dashboard UI e2e report (live preview, 2026-12-07)

Method: headless Chromium driven by Playwright (node library at ~/node_modules/playwright, scripts in
/private/tmp/claude-501/s/305721115655/scratchpad/e2e/scripts/). I used scripts instead of the Playwright MCP tools so the admin token
came from preview.env and never entered tool arguments or logs. The token and project were set in localStorage
(`gatelane.token` / `gatelane.project`) as the sidebar does; project switching and the environment filter were also driven
through the sidebar `<select>`s. Every page was loaded per project. For each page I captured console errors, uncaught
exceptions, failed or 4xx/5xx `/v1/*` calls and the `X-Gatelane-Project` header on each API call (all matched the
selected project), plus a full-page screenshot.
Screenshots: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/ (`<project>__<route>.png`, `d__*`, `f__*`, `m__*`).
Raw outputs: crawl-*.json, detail-out.txt, forms-out.txt in the same folder.

Writes were made only in e2e-check: prompts `uie2emxd7xgb5/p`, `uie2emxd7yech/p`, `uie2emxd7yech-flat`; eval datasets `uie2e*-ds` (1 item each);
score configs `uie2e*_sc`; queues `uie2e*-q`; dashboards `uie2e*-dash`. Nothing was written to default or quidproquo.

## Page x project matrix

| Page | default (nobodyclimb) | quidproquo | e2e-check |
|---|---|---|---|
| Traces | FAIL: negative latency `-2348ms` on a smoke-update row (#2); list and detail disagree on latency (#3) | PASS: 3 traces; env=production filter → 1 | PASS: 28+ traces; fewer than 50, so Next is disabled and pagination was not exercised |
| TraceDetail (`#trace/<id>`) | PASS for preview trace 57a8d962: 6 observations, generations with model/tokens/cost, scores section. Trace OUTPUT is `(empty)` because the app sends no output (data, not UI). FAIL #2 on smoke trace. | PASS for production trace d4455fe2: input/output/metadata, 5 spans, 3 scores. Note: tokens show `0 → 0` while the list shows `-` | PASS for the OTel trace (agent/generation/tool tree, release, tags) |
| Cross-project trace URL | PASS: the API returns 404 for another project's trace id (no leak). FAIL low (#5) on the error message | same | same |
| Sessions | PASS: empty state | PASS: empty | PASS: list and session detail work |
| Users | PASS: list and user detail; "all traces" link → `#traces?userId=` filters correctly | PASS | PASS |
| Scores | PASS: trace link opens `#trace/smoke-trace-1` | PASS: 6 scores | PASS |
| Metrics | FAIL low: Cost tile shows `$0.00` for $0.003 of real cost (#7) | PASS: "No generations"; quidproquo sends no generation observations (see notes) | PASS |
| Dashboards | PASS: empty | PASS | FAIL low: table widget header shows raw `COUNT_COUNT` (#6); create and open work |
| Alerts | PASS: empty; form renders | PASS | PASS: form renders (no rule created) |
| Prompts | PASS: empty | PASS | PASS: create text prompt, name with `/` (`%2F` route), detail, list link |
| PromptAutomations | PASS | PASS | PASS |
| Playground | PASS: renders (not run on real projects) | PASS | PASS |
| EvalDatasets | PASS | PASS | PASS: create, open, add item |
| Datasets | PASS: empty | PASS | PASS: frozen dataset shown only here |
| Evaluators | PASS: empty | PASS | **FAIL high: whole app goes blank (#1)** |
| Annotation | PASS | PASS | PASS: create score config and queue |
| ModelPrices | FAIL low (#4): shared/global prices look project-owned and show Delete | FAIL low (#4) | FAIL low (#4) |
| Projects | PASS: 3 projects, trace counts | PASS | PASS |
| Captures | PASS: empty | PASS | PASS |
| Canary | PASS: empty | PASS | PASS |
| Promotions | PASS: empty | PASS | PASS |
| ReplayRuns | PASS: empty | PASS | PASS |
| Scan | PASS: empty, upload control shown | PASS | PASS |
| AuditLog | PASS: empty | PASS | PASS |
| Project switcher / env filter | PASS: switching resets data, env list is per project, header always matches. FAIL low (#8) when switching while on a detail page | PASS | PASS |
| Data isolation (leak) | PASS: e2e-check prompts, datasets, score configs and dashboards do not appear in default; quidproquo trace 404s under default and vice versa | PASS | PASS |

Totals: 78 cells (26 rows × 3 projects): 66 PASS, 12 FAIL (cells marked FAIL anywhere in the cell, incl. "same") (8 distinct issues), 0 SKIP. Pagination beyond page 1 was not exercisable (every project has fewer than 50 traces).

## FAILs

### 1. Evaluators page crashes the whole SPA (blank page) when an evaluator has a non-array `filter.tags` — HIGH
- Steps: select project `e2e-check`, open `#evaluators`.
- Expected: the evaluator list renders. A malformed filter is shown as-is or rejected by the API.
- Actual: blank white page. Uncaught `TypeError: f.filter.tags.join is not a function`. The sidebar is gone too, and later hash navigation (e.g. `#traces`) stays blank until a full reload, because there is no React error boundary.
- Cause: evaluators `e2e228ce4-ev-tagstr` and `e2e228ce4-ev-x` were stored with `filter: {"tags":"ab"}`. The worker's `filter` validation (apps/worker/src/eval-api.ts ~L504-510) only checks that `filter` is an object and that `observationType` is valid. It does not check that `tags` is a string array. The dashboard then calls `r.filter.tags.join(",")`.
- Screenshot: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/m__e2e-evaluators-crash.png (also e2e-check__evaluators.png)
- Suspected files: apps/dashboard/src/pages/Evaluators.tsx:175; apps/worker/src/eval-api.ts:504-510; no ErrorBoundary in apps/dashboard/src/App.tsx / components/Layout.tsx. Any project with one such evaluator (it can be created through the public API) loses its Evaluators page.

### 2. Negative latency shown for a trace/span whose endTime < startTime — MEDIUM
- Steps: project default (nobodyclimb), `#traces`. Row `smoke-update` at 12/7 7:44:47 PM (trace 94ded7f0-…).
- Expected: invalid durations are clamped or rejected, or shown as `-`/flagged.
- Actual: the list shows Latency `-2348ms`. On `#trace/94ded7f0-6513-484e-88f4-cd754d4eace3` the span row shows `-2348ms`. The observation has startTime 11:44:50.320Z and endTime 11:44:47.972Z, and ingestion accepted it.
- Screenshots: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/default__traces.png, /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/d__nbc-smoke-trace-neglat.png
- Suspected: apps/dashboard/src/components/format.tsx `fmtMs` (no negative guard); trace list `latencyMs` computation in apps/worker/src/tracing-api.ts; ingestion does not validate endTime >= startTime.

### 3. Trace latency differs between list and detail — LOW
- Steps: default project. `smoke-trace-1`: the list shows Latency `-`, but `#trace/smoke-trace-1` shows `6.00s`. For 94ded7f0 the list shows `-2348ms` and the detail header shows `-`. ai-ask trace e7227283 shows `-` in the list.
- Expected: the same number in both places.
- Actual: the list uses the API's `latencyMs` (which needs endTime). The detail header computes its own range over observation start times (`range.span`).
- Screenshots: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/d__nbc-scores-link.png, /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/default__traces.png
- Suspected: apps/dashboard/src/pages/TraceDetail.tsx:168 versus apps/worker/src/tracing-api.ts (list latencyMs).

### 4. Model prices: shared (global) prices look project-owned and offer Delete in every project — LOW
- Steps: select quidproquo or e2e-check, open `#model-prices`.
- Expected: global prices (API returns `shared: true`) are marked "shared/global". Delete is hidden, or warns that it affects all projects.
- Actual: the same two `@cf/...` prices appear in every project with a plain Delete button. As admin, deleting from any project removes the price globally (`DELETE ... OR project_id IS NULL` for admin). I did not click it.
- Screenshot: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/quidproquo__model-prices.png
- Suspected: apps/dashboard/src/pages/ModelPrices.tsx (ignores `shared`); apps/worker/src/eval-api.ts:94.

### 5. Trace-not-found shows a bare `Error: Error: API error: 404` — LOW
- Steps: project quidproquo, open `#trace/57a8d962-f51d-4945-bdd5-d03d1e7da2b4` (a nobodyclimb trace), or `#trace/does-not-exist`.
- Expected: "Trace not found in project X — it may belong to another project" with a project hint.
- Actual: `Error: Error: API error: 404` (the "Error:" prefix is doubled). Isolation itself is correct.
- Screenshot: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/d__qpq-leak-default-trace.png
- Suspected: apps/dashboard/src/pages/TraceDetail.tsx error render; apps/dashboard/src/lib/api.ts fetchJson message.

### 6. Dashboard table widget shows raw column key `COUNT_COUNT` — LOW
- Steps: e2e-check → Dashboards → create a dashboard. Look at the default widget "Errors per level".
- Expected: header "Count".
- Actual: headers `LEVEL | COUNT_COUNT`.
- Screenshot: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/f__dashboard-create.png
- Suspected: apps/dashboard/src/pages/Dashboards.tsx:172-173 (`label: c` uses the raw `<aggregation>_<measure>` key).

### 7. Metrics "Cost" tile rounds small costs to `$0.00` — LOW
- Steps: default project → `#metrics` (7 days).
- Expected: about `$0.0030`, consistent with the Users page ($0.00301) and the chart axis.
- Actual: `$0.00`, so a real nonzero cost reads as zero.
- Screenshot: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/default__metrics.png
- Suspected: apps/dashboard/src/pages/Metrics.tsx:129 (`toFixed(2)`; use `fmtCost` from components/format.tsx).

### 8. Switching project while on a detail page leaves a 404 error page — LOW
- Steps: e2e-check → open any trace → switch the Project select to quidproquo.
- Expected: navigate to the list page of the new project, or keep the detail only if it exists there.
- Actual: stays on `#trace/tr-r1-race-9` and shows `Error: Error: API error: 404`.
- Screenshot: /private/tmp/claude-501/s/305721115655/scratchpad/e2e/ui/m__e2e-switch-from-detail.png
- Suspected: apps/dashboard/src/components/Layout.tsx `pickProject` (~L133).

## Other observations (not dashboard bugs / minor UX)
- quidproquo: LLM usage is only in span `output.token_usage`, and there are no `generation` observations. So tokens, cost and Metrics are empty (Users shows `- → -`), and the trace detail header shows `Tokens 0 → 0` while the list shows `-`. This is an integration issue on the quidproquo side; the header mismatch is a cosmetic UI inconsistency.
- quidproquo `userId` is the client IP address (2407:…). This is probably unintended PII in traces (integration side).
- nobodyclimb `ai-ask` traces have no trace-level output, so the OUTPUT column is blank (integration side).
- Traces empty state says "No traces. Send events to POST /v1/ingestion…" even when filters simply match nothing. This is misleading (low).
- Filters persist when clicking the Traces nav link while already on `#traces`, because the same hash means no remount (minor).
- Sidebar footer shows `v0.0.0-dev` on the live deployment (hard-coded in components/Layout.tsx:63).
- No console errors and no failed API calls on any page of default or quidproquo.
