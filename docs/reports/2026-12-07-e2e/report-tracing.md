# gatelane live black-box test: tracing, Langfuse compatibility, analytics

- Target: the live preview deployment (`$GATELANE_URL` from `~/.config/gatelane/preview.env`), tested 2026-12-07
- All test data was written to project `e2e-check` with the E2E key. Ids are prefixed `tr-r1-…`, `u-r1-…` and `s-r1-…`, and several traces are dated 2026-12-05.
- nobodyclimb and quidproquo keys were used only for reads and for isolation probes. The writes they attempted targeted e2e ids and were refused, apart from one documented exception: the bad-JSON OTLP probes and the empty OTLP batch, which write nothing.
- Scripts: `/private/tmp/claude-501/s/305721115655/scratchpad/e2e/tracing/`. Each `tN-*.mjs` writes `results-tN.json`, and `merge.mjs` builds the table below.
  - Run with `RUN=r1 ./run.sh tN-xxx.mjs`. `run.sh` sources both env files and `lib.mjs` holds the helpers.
  - t1 = raw ingestion, t2 = Langfuse JS SDK 3.38.6, t3 = OTLP JSON/protobuf/gzip, t4 = reads/filters/sessions/users/scores/legacy endpoints, t5 = isolation + instance-wide routes + model prices, t6 = metrics v2/dashboards/alerts, t7 = metrics validation, t8 = attack-vector + deletes, t9 = concurrency (known bug).
  - The tests depend on each other: t4–t9 read data created by t1/t4, so run them in order with the same `RUN`.

**Totals: PASS 201, FAIL 41 rows (11 distinct bugs, below), SKIP 1.** Several FAIL rows share a root cause. The 5 `flush1` SDK rows are all the known race. The 10 `langfuse-read-api` rows are one gap. The 11 instance-wide route rows are one bug.

## Results table

| # | Area | Feature / route tested | Result | Note |
|---|---|---|---|---|
| 1 | ingestion | POST /api/public/ingestion returns 207 | PASS |  |
| 2 | ingestion | valid events (11) all succeed | PASS |  |
| 3 | ingestion | invalid events (8) each reported as per-event 400 | PASS |  |
| 4 | ingestion | GET /v1/traces/:id 200 | PASS |  |
| 5 | ingestion | trace fields preserved (name,user,session,tags,metadata,input,output,release,version,env) | PASS |  |
| 6 | ingestion | 4 observations stored (span, generation, event, tool) | PASS |  |
| 7 | ingestion | generation usage normalized (input 1000, output 500, total 1500) | PASS |  |
| 8 | ingestion | generation cost inferred for gpt-4o-mini | PASS |  |
| 9 | ingestion | generation-update without type keeps type=generation & sets level | PASS |  |
| 10 | ingestion | generation latencyMs = 500 | PASS |  |
| 11 | ingestion | span-update sets endTime/output, keeps input/name | PASS |  |
| 12 | ingestion | event-create: type event, endTime=startTime, level WARNING | PASS |  |
| 13 | ingestion | observation-create type TOOL → tool; observation-update keeps type | PASS |  |
| 14 | ingestion | tree nests gen/event/tool under span | PASS |  |
| 15 | ingestion | NUMERIC score | PASS |  |
| 16 | ingestion | CATEGORICAL score with observationId | PASS |  |
| 17 | ingestion | BOOLEAN score value 1 stringValue True | PASS |  |
| 18 | ingestion | invalid JSON → 400 | PASS |  |
| 19 | ingestion | missing batch → 400 | PASS |  |
| 20 | ingestion | body `null` → 400 (not 500) | FAIL | {"status":500,"text":"Internal Server Error"} |
| 21 | ingestion | batch containing null element → 207 with per-event error (not 500) | FAIL | {"status":500,"text":"Internal Server Error"} |
| 22 | ingestion | batch containing string element → 207 per-event error | PASS |  |
| 23 | ingestion | batch > 1000 → 413 | PASS |  |
| 24 | ingestion | empty batch → 207 with empty arrays | PASS |  |
| 25 | ingestion | POST /v1/ingestion works | PASS |  |
| 26 | ingestion | no auth → 401 | PASS |  |
| 27 | ingestion | wrong secret → 401 | PASS |  |
| 28 | ingestion | mismatched pk with valid sk → 401 | PASS |  |
| 29 | ingestion | Bearer sk accepted → e2e-check | PASS |  |
| 30 | ingestion | invalid level value rejected (Langfuse enum DEBUG/DEFAULT/WARNING/ERROR) | FAIL | {"resp":{"successes":[{"id":"lvl","status":201}],"errors":[]},"stored":"BANANA"} |
| 31 | ingestion | invalid score source rejected (API/EVAL/ANNOTATION) | FAIL | {"resp":{"successes":[{"id":"src","status":201}],"errors":[]},"stored":["HACKER"]} |
| 32 | ingestion | trace timestamp with +08:00 offset found by since/until (UTC window containing it) | FAIL | {"traces":[]} |
| 33 | ingestion | inferred cost recomputed when a later update changes usage | FAIL | {"before":{"u":{"input":10,"output":10,"total":20},"cost":0.0000075},"after":{"u":{"input":100000,"output":100000,"total":200000},"cost":0.0000075}} |
| 34 | ingestion | explicit costDetails wins (total 0.75) | PASS |  |
| 35 | ingestion | OpenAI usage schema split (input 60, input_cached_tokens 40, output 50, total 150) | PASS |  |
| 36 | langfuse-sdk | onebatch: SDK reported no ingestion errors | PASS |  |
| 37 | langfuse-sdk | onebatch: trace stored with name/user/session/tags/env/release | PASS |  |
| 38 | langfuse-sdk | onebatch: trace.update output + merged metadata kept | PASS |  |
| 39 | langfuse-sdk | onebatch: 4 observations, nesting span>inner>gen/event | PASS |  |
| 40 | langfuse-sdk | onebatch: generation usage + inferred cost + endTime | PASS |  |
| 41 | langfuse-sdk | onebatch: span end sets endTime + output | PASS |  |
| 42 | langfuse-sdk | onebatch: observation environment = sdk-env | PASS |  |
| 43 | langfuse-sdk | onebatch: scores (numeric trace + categorical observation) | PASS |  |
| 44 | langfuse-sdk | default: SDK reported no ingestion errors | PASS |  |
| 45 | langfuse-sdk | default: trace stored with name/user/session/tags/env/release | PASS |  |
| 46 | langfuse-sdk | default: trace.update output + merged metadata kept | PASS |  |
| 47 | langfuse-sdk | default: 4 observations, nesting span>inner>gen/event | PASS |  |
| 48 | langfuse-sdk | default: generation usage + inferred cost + endTime | PASS |  |
| 49 | langfuse-sdk | default: span end sets endTime + output | PASS |  |
| 50 | langfuse-sdk | default: observation environment = sdk-env | PASS |  |
| 51 | langfuse-sdk | default: scores (numeric trace + categorical observation) | PASS |  |
| 52 | langfuse-sdk | flush1: SDK reported no ingestion errors | PASS |  |
| 53 | langfuse-sdk | flush1: trace stored with name/user/session/tags/env/release | FAIL | {"id":"tr-r1-sdk-flush1","name":null,"userId":null,"sessionId":null,"tags":[],"metadata":{"b":2},"input":null,"output":{"answer":42},"release":"rel-1","version":null,"environment":"sdk-env","timestamp":"2026-12-07T11:59: |
| 54 | langfuse-sdk | flush1: trace.update output + merged metadata kept | FAIL | {"input":null,"output":{"answer":42},"metadata":{"b":2}} |
| 55 | langfuse-sdk | flush1: 4 observations, nesting span>inner>gen/event | FAIL | [["tr-r1-sdk-flush1-ev","tr-r1-sdk-flush1-inner"],["tr-r1-sdk-flush1-inner",null],["tr-r1-sdk-flush1-span",null],["tr-r1-sdk-flush1-gen",null]] |
| 56 | langfuse-sdk | flush1: generation usage + inferred cost + endTime | FAIL | {"usage":{"input":2000,"output":1000,"total":3000},"cost":null,"end":"2026-12-07T11:59:37.384Z","out":{"content":"hello"}} |
| 57 | langfuse-sdk | flush1: span end sets endTime + output | FAIL | {"id":"tr-r1-sdk-flush1-span","traceId":"tr-r1-sdk-flush1","parentObservationId":null,"type":"span","name":null,"startTime":"2026-12-07T11:59:39.668Z","endTime":"2026-12-07T11:59:37.384Z","completionStartTime":null,"late |
| 58 | langfuse-sdk | flush1: observation environment = sdk-env | FAIL | ["sdk-env","default","default","default"] |
| 59 | langfuse-sdk | flush1: scores (numeric trace + categorical observation) | PASS |  |
| 60 | otlp | OTLP JSON POST → 200 partialSuccess {} | PASS |  |
| 61 | otlp | trace from root span: name, user, session, tags, env, release, metadata | PASS |  |
| 62 | otlp | types: agent / generation / tool | PASS |  |
| 63 | otlp | GenAI usage split (input 1000, cache_read 200, output 300), model params | PASS |  |
| 64 | otlp | GenAI cost inferred | PASS |  |
| 65 | otlp | status code 2 → level ERROR, statusMessage | PASS |  |
| 66 | otlp | input/output messages parsed as JSON | PASS |  |
| 67 | otlp | tool args/result mapped | PASS |  |
| 68 | otlp | unmapped attributes kept in metadata.attributes; resource + scope kept | PASS |  |
| 69 | otlp | latency 900ms on root; nesting tool under generation | PASS |  |
| 70 | otlp | observation environment from resource | PASS |  |
| 71 | otlp | gzip JSON at /v1/otel/v1/traces → 200 | PASS |  |
| 72 | otlp | base64 ids normalized to hex; OpenInference LLM mapped (model, usage, cost) | PASS |  |
| 73 | otlp | protobuf POST → 200 application/x-protobuf empty body | PASS |  |
| 74 | otlp | protobuf trace: name from langfuse.trace.name, user, env, generation usage+cost | PASS |  |
| 75 | otlp | invalid JSON → 400 | PASS |  |
| 76 | otlp | invalid protobuf → 400 | PASS |  |
| 77 | otlp | resourceSpans not an array → 400 (not 500) | PASS |  |
| 78 | otlp | JSON body null → 400/200 (not 500) | FAIL | {"s":500,"t":"Internal Server Error"} |
| 79 | otlp | garbage startTimeUnixNano handled (not 500) | PASS |  |
| 80 | otlp | no auth → 401 | PASS |  |
| 81 | otlp | isolation: other project's OTLP span into e2e trace id is rejected (rejectedSpans=1) and not attached | PASS |  |
| 82 | otlp | isolation: other project reusing an e2e span id is rejected and e2e span unchanged | PASS |  |
| 83 | reads | seed 12 traces + generations | PASS |  |
| 84 | reads | filter userId | PASS |  |
| 85 | reads | filter sessionId | PASS |  |
| 86 | reads | filter name (+search prefix) | PASS |  |
| 87 | reads | filter environment | PASS |  |
| 88 | reads | filter tags (AND) | PASS |  |
| 89 | reads | filter tag (single) | PASS |  |
| 90 | reads | filter since/until [2,5) | PASS |  |
| 91 | reads | search content (input) | PASS |  |
| 92 | reads | search without content does not match input | PASS |  |
| 93 | reads | search '%' escaped (matches only literal %) | PASS |  |
| 94 | reads | pagination limit/offset covers 12 without dupes, ordered desc by timestamp | PASS |  |
| 95 | reads | limit=0 handled (defaults) | PASS |  |
| 96 | reads | bad limit/offset → defaults, no 500 | PASS |  |
| 97 | reads | list rollups: observationCount, errorCount, usage, cost, latency | PASS |  |
| 98 | reads | GET missing trace → 404 | PASS |  |
| 99 | reads | sessions list aggregates traceCount/userIds | PASS |  |
| 100 | reads | sessions filter userId | PASS |  |
| 101 | reads | sessions filter environment | PASS |  |
| 102 | reads | session detail: 6 traces ascending + session score | PASS |  |
| 103 | reads | missing session → 404 | PASS |  |
| 104 | reads | sessions pagination | PASS |  |
| 105 | reads | users list rollups (traceCount 4, sessionCount 2, obs 4, tokens 400/40, cost) | PASS |  |
| 106 | reads | user detail | PASS |  |
| 107 | reads | missing user → 404 | PASS |  |
| 108 | reads | users filter environment | PASS |  |
| 109 | reads | POST /v1/scores boolean true → 201 | PASS |  |
| 110 | reads | POST /v1/scores string → CATEGORICAL | PASS |  |
| 111 | reads | TEXT score > 500 chars → 400 | PASS |  |
| 112 | reads | score without traceId/sessionId → 400 | PASS |  |
| 113 | reads | score invalid JSON → 400 | PASS |  |
| 114 | reads | GET /v1/scores filter traceId; boolean stored value 1/True | PASS |  |
| 115 | reads | GET /v1/scores filter name+source | PASS |  |
| 116 | reads | GET /v1/scores supports offset pagination | FAIL | {"withOffset":"d2578de1-c34f-4c30-bea8-6190c35fc706","without":"d2578de1-c34f-4c30-bea8-6190c35fc706"} |
| 117 | reads | legacy POST /api/public/traces → 201 {id} | PASS |  |
| 118 | reads | legacy POST /spans → 201 | PASS |  |
| 119 | reads | legacy PATCH /spans (traceId resolved) → 200 | PASS |  |
| 120 | reads | legacy POST /generations → 201 | PASS |  |
| 121 | reads | legacy PATCH /generations → 200 | PASS |  |
| 122 | reads | legacy PATCH unknown id → 404 | PASS |  |
| 123 | reads | legacy POST /events (generated id) → 201 | PASS |  |
| 124 | reads | legacy POST /scores → 201 | PASS |  |
| 125 | reads | legacy body array → 400 | PASS |  |
| 126 | reads | legacy objects stored (span end+output, generation legacy usage camelCase + cost) | PASS |  |
| 127 | reads | GET /v1/environments lists rd-prod/rd-staging with counts | PASS |  |
| 128 | reads | GET /v1/metrics/daily aggregates 12 gens, 1200 in, 1 error, latency p50 | PASS |  |
| 129 | reads | metrics/daily environment filter | PASS |  |
| 130 | langfuse-read-api | GET /api/public/traces/<id>-0 (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 131 | langfuse-read-api | GET /api/public/traces (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 132 | langfuse-read-api | GET /api/public/observations (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 133 | langfuse-read-api | GET /api/public/scores (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 134 | langfuse-read-api | GET /api/public/sessions (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 135 | langfuse-read-api | GET /api/public/health (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 136 | langfuse-read-api | GET /api/public/projects (Langfuse SDK fetch*/auth_check) | FAIL | 404 |
| 137 | isolation | nbc key GET /v1/traces/tr-<run>-a → 404 | PASS |  |
| 138 | isolation | nbc key GET /v1/sessions/s-<run>-rdA → 404 | PASS |  |
| 139 | isolation | nbc key GET /v1/users/u-<run>-rd0 → 404 | PASS |  |
| 140 | isolation | nbc key GET /v1/traces/tr-<run>-a/attack-vector → 404 | PASS |  |
| 141 | isolation | nbc key trace list search finds no e2e traces | PASS |  |
| 142 | isolation | qpq key trace list userId filter finds none | PASS |  |
| 143 | isolation | nbc key score list for e2e trace → empty | PASS |  |
| 144 | isolation | nbc key sessions → none of e2e | PASS |  |
| 145 | isolation | nbc key users → none of e2e | PASS |  |
| 146 | isolation | nbc key environments do not include e2e envs | PASS |  |
| 147 | isolation | nbc key + X-Gatelane-Project: e2e-check header ignored → 404 | PASS |  |
| 148 | isolation | nbc key + ?projectId=e2e-check ignored → 404 | PASS |  |
| 149 | isolation | admin token + X-Gatelane-Project e2e-check reads trace | PASS |  |
| 150 | isolation | admin token + unknown project → 404 | PASS |  |
| 151 | isolation | nbc ingestion into e2e trace/obs/score ids → per-event 409 for all 5 | PASS |  |
| 152 | isolation | nbc legacy PATCH /spans on e2e span → 404 | PASS |  |
| 153 | isolation | nbc POST /v1/scores on e2e trace → 409 | PASS |  |
| 154 | isolation | e2e trace untouched after hijack attempts | PASS |  |
| 155 | isolation | nbc score referencing e2e observationId → 409 | PASS |  |
| 156 | isolation | project key refused on instance-wide GET /v1/projects | PASS |  |
| 157 | isolation | project key refused on instance-wide POST /v1/projects | PASS |  |
| 158 | isolation | project key refused on instance-wide GET /v1/projects/e2e-check/api-keys | PASS |  |
| 159 | isolation | project key refused on instance-wide GET /v1/oob | PASS |  |
| 160 | isolation | project key refused on instance-wide GET /v1/captures | FAIL | {"status":200,"body":"{\"captures\":[]}"} |
| 161 | isolation | project key refused on instance-wide GET /v1/replay-runs | FAIL | {"status":200,"body":"{\"runs\":[]}"} |
| 162 | isolation | project key refused on instance-wide GET /v1/promotions | FAIL | {"status":200,"body":"{\"promotions\":[]}"} |
| 163 | isolation | project key refused on instance-wide GET /v1/audit-log | FAIL | {"status":200,"body":"{\"entries\":[]}"} |
| 164 | isolation | project key refused on instance-wide GET /v1/canaries | FAIL | {"status":200,"body":"{\"canaries\":[]}"} |
| 165 | isolation | project key refused on instance-wide GET /v1/datasets | FAIL | {"status":200,"body":"{\"datasets\":[{\"id\":\"27287775-f91b-4766-8c97-bfa47aa1d0bb\",\"name\":\"e2e228ce4-ds\",\"description\":\"d\",\"source_kind\":\"prod\",\""} |
| 166 | isolation | unauthenticated GET /v1/captures refused | FAIL | {"status":200,"body":"{\"captures\":[]}"} |
| 167 | isolation | unauthenticated GET /v1/replay-runs refused | FAIL | {"status":200,"body":"{\"runs\":[]}"} |
| 168 | isolation | unauthenticated GET /v1/promotions refused | FAIL | {"status":200,"body":"{\"promotions\":[]}"} |
| 169 | isolation | unauthenticated GET /v1/audit-log refused | FAIL | {"status":200,"body":"{\"entries\":[]}"} |
| 170 | isolation | unauthenticated GET /v1/datasets refused | FAIL | {"status":200,"body":"{\"datasets\":[{\"id\":\"27287775-f91b-4766-8c97-bfa47aa1d0bb\",\"name\":\"e2e228ce4-ds\",\"description\":\"d\",\"source_kind\":\"prod\",\"source_ref\":\"eval-dataset:e2e228ce4-ds\","} |
| 171 | isolation | project key POST /v1/model-prices (project scoped) → 201 | PASS |  |
| 172 | isolation | project key cannot add shared price → 403 | PASS |  |
| 173 | isolation | nbc key does not see e2e project price | PASS |  |
| 174 | isolation | nbc key DELETE e2e price has no effect | PASS |  |
| 175 | cost | custom project model price used for inference (1000*1000/1e6 + 1000*2000/1e6 = 3) | PASS |  |
| 176 | isolation | e2e key deletes its own price → 204 | PASS |  |
| 177 | metrics-v2 | GET /api/public/v2/metrics observations count/sum/p50 → {data:[...]} Langfuse keys | PASS |  |
| 178 | metrics-v2 | POST /v1/metrics/query dimension environment | PASS |  |
| 179 | metrics-v2 | timeDimension hour → 24 buckets, 12 non-empty | PASS |  |
| 180 | metrics-v2 | histogram 4 bins sums to 12 | PASS |  |
| 181 | metrics-v2 | arrayOptions tags filter + traceName dimension | PASS |  |
| 182 | metrics-v2 | userId filter | PASS |  |
| 183 | metrics-v2 | high-cardinality dimension traceId → 400 | PASS |  |
| 184 | metrics-v2 | unknown view → 400 | PASS |  |
| 185 | metrics-v2 | to <= from → 400 | PASS |  |
| 186 | metrics-v2 | missing query param → 400 | PASS |  |
| 187 | metrics-v2 | malformed query JSON → 400 | PASS |  |
| 188 | metrics-v2 | unsupported operator → 400 | FAIL | 200 |
| 189 | metrics-v2 | stringObject without key → 400 | PASS |  |
| 190 | metrics-v2 | huge minute range does not 500/timeout (bucket explosion guard) | FAIL | {"status":503,"len":4726,"t":"<!DOCTYPE html>\n<!--[if lt IE 7]> <html class=\"no-js ie6 oldie\" lang=\"en-US\"> <![endif]-->\n<!--[if IE 7]>    <html class"} |
| 191 | metrics-v2 | scores-numeric view by name (quality avg 0.8) | PASS |  |
| 192 | metrics-v2 | scores-categorical view by stringValue | PASS |  |
| 193 | metrics-v2 | scores-boolean view | PASS |  |
| 194 | metrics-v2 | isolation: nbc key metrics over e2e trace ids → 0 | PASS |  |
| 195 | dashboards | POST /v1/dashboards → 201 with widget id, query without time range | PASS |  |
| 196 | dashboards | GET /v1/dashboards lists it | PASS |  |
| 197 | dashboards | GET /v1/dashboards/:id | PASS |  |
| 198 | dashboards | PUT name only keeps widgets/description | PASS |  |
| 199 | dashboards | PUT invalid chartType → 400 | PASS |  |
| 200 | dashboards | line widget without timeDimension → 400 | PASS |  |
| 201 | dashboards | POST without name → 400 | PASS |  |
| 202 | dashboards | POST invalid JSON → 400 | PASS |  |
| 203 | dashboards | 41 widgets → 400 | PASS |  |
| 204 | dashboards | widget with bogus measure → 400 | PASS |  |
| 205 | dashboards | isolation: nbc GET e2e dashboard → 404 | PASS |  |
| 206 | dashboards | isolation: nbc PUT e2e dashboard → 404 | PASS |  |
| 207 | dashboards | isolation: nbc DELETE e2e dashboard has no effect | PASS |  |
| 208 | dashboards | isolation: nbc list excludes e2e dashboard | PASS |  |
| 209 | dashboards | DELETE → 204, then 404 | PASS |  |
| 210 | dashboards | DELETE nonexistent → 404 (or 204 idempotent) | PASS |  |
| 211 | alerts | POST /v1/alerts → 201, url hidden (displayUrl), hasSecret | PASS |  |
| 212 | alerts | http (non-https) url → 400 | PASS |  |
| 213 | alerts | slack url not on hooks.slack.com → 400 | PASS |  |
| 214 | alerts | alert with dimensions → 400 | PASS |  |
| 215 | alerts | windowMinutes 0 → 400 | PASS |  |
| 216 | alerts | operator == → 400 | PASS |  |
| 217 | alerts | short secret → 400 | PASS |  |
| 218 | alerts | evaluate with no matching data → state ok, value 0 | PASS |  |
| 219 | alerts | evaluate after data → firing, notified | PASS |  |
| 220 | alerts | events record the firing delivery (success to https echo) | PASS |  |
| 221 | alerts | re-evaluate while still firing → no new notification | PASS |  |
| 222 | alerts | PATCH threshold | PASS |  |
| 223 | alerts | after raising threshold → resolved notification | PASS |  |
| 224 | alerts | POST /alerts/:id/test → delivered | PASS |  |
| 225 | alerts | PATCH channel without url → 400 | PASS |  |
| 226 | alerts | disabled alert not evaluated | PASS |  |
| 227 | alerts | GET /v1/alerts lists it | PASS |  |
| 228 | alerts | isolation: nbc GET e2e alert → 404 | PASS |  |
| 229 | alerts | isolation: nbc PATCH → 404 | PASS |  |
| 230 | alerts | isolation: nbc events → 404 | PASS |  |
| 231 | alerts | isolation: nbc test → 404 | PASS |  |
| 232 | alerts | isolation: nbc DELETE has no effect | PASS |  |
| 233 | alerts | DELETE → 204 then 404 | PASS |  |
| 234 | metrics-v2 | invalid filter operator rejected regardless of data (validated up front) | FAIL | {"nullNamesWindow":200,"namedRowsWindow":400,"emptyWindow":200} |
| 235 | dashboards | widget with invalid filter operator rejected at save | FAIL | 201 |
| 236 | alerts | alert with invalid filter operator rejected at save (else it silently never evaluates) | FAIL | {"create":201,"evaluatedResultPresent":false,"lastEvaluatedAt":null} |
| 237 | metrics-v2 | no-dimension query over empty range returns one row with count 0 (Langfuse/SQL aggregate semantics) | SKIP | returns {data:[]}; Langfuse's exact empty-result shape not verified, so not counted as a bug |
| 238 | reads | GET /v1/traces/:id/attack-vector returns vector+yaml from generation user message | PASS |  |
| 239 | reads | attack-vector on trace without user message → 422 | PASS |  |
| 240 | langfuse-read-api | DELETE /api/public/traces/tr-<run>-rd-legacy (Langfuse trace/score delete) | FAIL | 404 |
| 241 | langfuse-read-api | DELETE /v1/traces/tr-<run>-rd-legacy (Langfuse trace/score delete) | FAIL | 404 |
| 242 | langfuse-read-api | DELETE /api/public/scores/x (Langfuse trace/score delete) | FAIL | 404 |
| 243 | ingestion | KNOWN: concurrent ingestion requests for same trace/span keep all fields (10 trials) | FAIL | 9/10 trials lost fields |

## Failures

### F1. Replay / canary read routes need no authentication at all. Project keys can also read instance-wide data.
- **Severity: high**
- **Repro:** `curl -s $GATELANE_URL/v1/datasets` with no Authorization header returns 200 and every dataset on the instance, including one created by another test run (`e2e228ce4-ds`). The same happens for `/v1/captures`, `/v1/replay-runs`, `/v1/promotions`, `/v1/audit-log`, `/v1/canaries` and their `/:id` variants. With a project key (E2E Basic auth) every one of these returns 200. Script: `tracing/t5-isolation.mjs` (rows "project key refused on instance-wide …" and "unauthenticated GET … refused").
- **Expected:** 401 without a token, and 403 for project keys. The README says every `/v1` endpoint except `/health` requires auth, and `auth.ts` says the gate features use `requireToken`, which refuses project keys.
- **Actual:** 200 with data, project-unscoped. Captures can contain production prompts and completions.
- **Code:** `apps/worker/src/replay-api.ts:4,26-90` (no middleware on `replayApi`). `apps/worker/src/canary-api.ts:42,52,69` (GET handlers skip `requireAuth`, which runs only on the POSTs at lines 79/158/213/268). `/v1/projects` and `/v1/oob` are guarded correctly.

### F2. (KNOWN, confirmed) Concurrent ingestion for the same trace or observation loses fields
- **Severity: high**
- **Repro:** `tracing/t9-race.mjs` sends trace-create+span-create, span-update and trace-update as 3 parallel requests. **9 out of 10 trials** lost fields: name, input or output, span endTime, metadata.
  - `tracing/t2-sdk.mjs` scenario `flush1` (Langfuse SDK with `flushAt: 1`) lost the trace name, userId, sessionId, tags and input.
  - In the same scenario, generation model and cost were null, parentObservationId was lost (no nesting), and observation environment came back as `default`.
  - The span's `startTime` was overwritten with server time later than its `endTime`, giving `latencyMs: -2284`.
- **Expected:** fields from every event are kept, whatever order the events arrive in.
- **Code:** `apps/worker/src/tracing-store.ts:135-168` (`upsertTrace`) and `:189-254` (`upsertObservation`) read the row and then `INSERT OR REPLACE` it. An update that arrives first also sets `start_time` to now (`:195`).

### F3. Inferred cost is frozen after the first inference and not recomputed when usage or model changes
- **Severity: medium**
- **Repro:** `tracing/t1-ingestion.mjs` (row "inferred cost recomputed…"). A generation-create with `model: gpt-4o-mini, usage {input:10, output:10}` gets cost 0.0000075. A later generation-update with `usage {input:100000, output:100000}` updates usage, but the cost stays 0.0000075.
- **Expected:** a server-inferred cost tracks the latest usage and model. Only a client-supplied cost should be sticky.
- **Code:** `apps/worker/src/tracing-store.ts:207-216`. The `cost_usd` and `cost_details` that were inferred earlier are read back as `prev` and treated as explicit (`costUsd === null` is false), so inference is skipped.

### F4. Timestamps with a UTC offset are stored verbatim, which breaks time filters, ordering and metrics windows
- **Severity: medium**
- **Repro:** `tracing/t1-ingestion.mjs` (row "trace timestamp with +08:00 offset…"). A trace-create with `timestamp: "2026-12-01T10:00:00+08:00"` (= 02:00Z) is stored as the raw string. `GET /v1/traces?userId=u-r1-off&since=2026-12-01T01:00:00.000Z&until=2026-12-01T03:00:00.000Z` returns `[]`.
- **Expected:** the trace is found. Timestamps should be normalised to UTC ISO on write, as Langfuse does.
- **Actual:** filters compare strings, so offset timestamps fall in the wrong window and sort wrongly. The same applies to observation `startTime`/`endTime` and score `timestamp`.
- **Code:** `apps/worker/src/tracing-api.ts:90,111-113` (`s()` passes strings through). Comparisons happen in `apps/worker/src/tracing-store.ts:496-497,589,619,693-697` and `apps/worker/src/metrics-v2.ts:170,176`.

### F5. One metrics query can crash the Worker (unbounded time buckets)
- **Severity: medium**
- **Repro:** `tracing/t6-analytics.mjs` (row "huge minute range…"):
  `POST /v1/metrics/query {"view":"observations","metrics":[{"measure":"count","aggregation":"count"}],"fromTimestamp":"2020-01-01T00:00:00Z","toTimestamp":"2030-01-01T00:00:00Z","timeDimension":{"granularity":"minute"}}`
  The same query works as GET on `/api/public/v2/metrics` and from a dashboard widget rendered over a long range.
- **Expected:** 400 (range too large for the granularity), or results capped at `row_limit`.
- **Actual:** HTTP 503 with the Cloudflare HTML error page. The Worker exceeds its resource limits building about 5.2M empty buckets. Any project key can trigger this.
- **Code:** `apps/worker/src/metrics-v2.ts:410-412`. With no dimensions, the `|| dims.length === 0` condition always fills every bucket, and the bucket array is built before the row-limit check.

### F6. Metrics filter operators are validated lazily, per row. Invalid filters are accepted, and alerts built on them silently never evaluate.
- **Severity: medium**
- **Repro:** `tracing/t7-lazyvalidation.mjs`. A filter of `{column:"name", operator:"regex", type:"string"}` gives:
  - 400 when the window has rows with a non-null name;
  - 200 when names are null or the window is empty.
  - `POST /v1/dashboards` with that filter in a widget returns 201.
  - `POST /v1/alerts` with it returns 201. After that, `POST /v1/alerts/evaluate` leaves the rule out of `results`, `lastEvaluatedAt` stays null, and the exception goes only to `console.error`.
- **Expected:** `parseQuery` rejects unknown operators and operator/type mismatches up front with 400.
- **Code:** `apps/worker/src/metrics-v2.ts:209-218` (filter validation checks the column only). `:252-303` (operator checked inside `likeOp`/`numOp`/`matches`, and only when the value is non-null). `apps/worker/src/alerts.ts:170-172` swallows the error.

### F7. Ingestion returns 500 for a `null` body or a `null` element in `batch`
- **Severity: low**
- **Repro:** `tracing/t1-ingestion.mjs`. `POST /api/public/ingestion` with body `null` returns 500. With `{"batch":[null,{…valid trace-create…}]}` it also returns 500, and the valid event is lost too.
- **Expected:** 400 for the body, and a 207 with a per-event 400 for the bad element. A string element already gets a per-event error.
- **Code:** `apps/worker/src/tracing-api.ts:196-205`. `payload.batch` is read on `null`, and `a.ev.type` / `ev.id` are read on a `null` element in the sort and loop.

### F8. OTLP JSON body `null` returns 500
- **Severity: low**
- **Repro:** `tracing/t3-otlp.mjs`. `POST /api/public/otel/v1/traces` with `Content-Type: application/json` and body `null` returns 500.
- **Expected:** 400.
- **Code:** `apps/worker/src/tracing-api.ts:266` calls `mapOtlpTraces(null)`, which reads `body.resourceSpans` at `apps/worker/src/otlp.ts:272`.

### F9. Ingestion accepts and stores invalid enum values
- **Severity: low**
- **Repro:** `tracing/t1-ingestion.mjs`. A span-create with `level: "BANANA"` is stored as `level: "BANANA"`. A score-create with `source: "HACKER"` is stored as `source: "HACKER"`. Both return 201.
- **Expected:** a per-event 400, as Langfuse does (level is DEBUG/DEFAULT/WARNING/ERROR; source is API/EVAL/ANNOTATION). As it stands, the bad values pollute the level and source dimensions in metrics and dashboards.
- **Code:** `apps/worker/src/tracing-api.ts:119` (`level`) and `:151` (`source`): an uppercase cast with no check.

### F10. `GET /v1/scores` has no pagination (offset ignored)
- **Severity: low**
- **Repro:** `tracing/t4-reads.mjs`. `GET /v1/scores?limit=1&offset=1` and `GET /v1/scores?limit=1` return the same score.
- **Expected:** offset paging, which traces, sessions and users all support. Without it, only the newest 1000 scores can ever be read.
- **Code:** `apps/worker/src/tracing-api.ts:426-435` (offset not passed through). `apps/worker/src/tracing-store.ts:666-685` (no OFFSET).

### F11. The Langfuse public read and delete API is not served under `/api/public` (compatibility gap; not claimed in the README)
- **Severity: low.** The README lists only write paths under `/api/public`, so this is a gap rather than a regression.
- **Repro:** `tracing/t4-reads.mjs` and `tracing/t8-misc.mjs`. All of the following return 404:
  - `GET /api/public/traces`, `/api/public/traces/:id`, `/api/public/observations`, `/api/public/scores`, `/api/public/sessions`;
  - `GET /api/public/health` and `/api/public/projects`, which the SDK `auth_check` uses;
  - `DELETE /api/public/traces/:id` and `/api/public/scores/:id`.
  - There is no trace or score delete anywhere (`DELETE /v1/traces/:id` also returns 404).
- **Expected:** Langfuse SDK calls such as `fetchTrace`, `fetchTraces`, `fetchObservations`, `getScores` and `auth_check` work against gatelane, and traces can be deleted.
- **Code:** `apps/worker/src/tracing-api.ts:297-345`. `langfuseCompatApi` mounts only OTLP, ingestion and the legacy write routes.

## Notes (not counted as bugs)
- A metrics query with no dimensions over an empty window returns `{data: []}`, not one row with `count_count: 0`. Alerts handle this (count becomes 0). Langfuse's exact shape was not verified, so this row is a SKIP.
- In raw ingestion, observations do not inherit the trace's `environment`; they default to `default`. The Langfuse SDKs and OTLP set it on every event, so this only affects hand-written clients.
- In OTLP, a trace upsert refused with 409 (another project's trace id) is not counted in `rejectedSpans`. Only the observation failure is counted, so the response still reports the rejection.
- Cleanup: dashboards, alerts and the custom model price created by the tests were deleted. The traces, observations and scores remain in `e2e-check`, because there is no delete API (F11).
