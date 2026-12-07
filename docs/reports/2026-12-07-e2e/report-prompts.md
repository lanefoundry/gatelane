# gatelane live black-box test — prompts, LLM features, gate auth

Date: 2026-12-07. Target: the live preview worker (GATELANE_URL). All writes went to project `e2e-check` (E2E key, or the admin token with `X-Gatelane-Project: e2e-check`). The nobodyclimb (`default`) and quidproquo keys were used only for reads and isolation checks. The one shared price (`e2e-fake-model`, admin) was deleted at the end. After cleanup, `default` and `quidproquo` have 0 prompts, 0 automations, 0 LLM connections, 0 e2e prices and no protected labels. The e2e automations and connections are deleted. Some test prompts and traces remain in `e2e-check`, which is temporary.

Scripts: `/private/tmp/claude-501/s/305721115655/scratchpad/e2e/t-*.mjs` (shared helper `lib.mjs`); raw results are in `results-*.json`.

**Totals: 244 PASS, 26 FAIL, 2 SKIP** (272 checks). The 26 failing checks come from **6 distinct bugs** (bug #1 alone accounts for 20 checks).

Note on two rows: the "label move fires updated" check was too strict and has been re-marked PASS (the extra `updated` event on v1 is correct). The first SDK cache check was replaced by a corrected check (`langfuse.updatePrompt` clears the SDK's own cache, so a raw HTTP update is used instead).

## Results table

| # | Area | Test | Result | Note |
|---|---|---|---|---|
| 1 | gate | GET /health | PASS | status 200 |
| 2 | gate | e2e key works on /v1/prompts | PASS | status 200 |
| 3 | gate | GET /v1/captures?limit=1 refuses no-auth | FAIL | no-auth 200 keys=captures bodylen=15 |
| 4 | gate | GET /v1/captures?limit=1 refuses project key | FAIL | project key 200 |
| 5 | gate | GET /v1/captures?limit=1 accepts capture/admin token | PASS | capture 200, admin 200 |
| 6 | gate | GET /v1/replay-runs refuses no-auth | FAIL | no-auth 200 keys=runs bodylen=11 |
| 7 | gate | GET /v1/replay-runs refuses project key | FAIL | project key 200 |
| 8 | gate | GET /v1/replay-runs accepts capture/admin token | PASS | capture 200, admin 200 |
| 9 | gate | GET /v1/promotions refuses no-auth | FAIL | no-auth 200 keys=promotions bodylen=17 |
| 10 | gate | GET /v1/promotions refuses project key | FAIL | project key 200 |
| 11 | gate | GET /v1/promotions accepts capture/admin token | PASS | capture 200, admin 200 |
| 12 | gate | GET /v1/audit-log refuses no-auth | FAIL | no-auth 200 keys=entries bodylen=14 |
| 13 | gate | GET /v1/audit-log refuses project key | FAIL | project key 200 |
| 14 | gate | GET /v1/audit-log accepts capture/admin token | PASS | capture 200, admin 200 |
| 15 | gate | GET /v1/canaries?limit=1 refuses no-auth | FAIL | no-auth 200 keys=canaries bodylen=15 |
| 16 | gate | GET /v1/canaries?limit=1 refuses project key | FAIL | project key 200 |
| 17 | gate | GET /v1/canaries?limit=1 accepts capture/admin token | PASS | capture 200, admin 200 |
| 18 | gate | GET /v1/datasets?limit=1 refuses no-auth | FAIL | no-auth 200 keys=datasets bodylen=15 |
| 19 | gate | GET /v1/datasets?limit=1 refuses project key | FAIL | project key 200 |
| 20 | gate | GET /v1/datasets?limit=1 accepts capture/admin token | PASS | capture 200, admin 200 |
| 21 | gate | GET /v1/datasets/nonexistent-id refuses no-auth | FAIL | no-auth 404 keys=error bodylen=21 |
| 22 | gate | GET /v1/datasets/nonexistent-id refuses project key | FAIL | project key 404 |
| 23 | gate | GET /v1/datasets/nonexistent-id accepts capture/admin token | PASS | capture 404, admin 404 |
| 24 | gate | GET /v1/replay-runs/nonexistent refuses no-auth | FAIL | no-auth 404 keys=error bodylen=21 |
| 25 | gate | GET /v1/replay-runs/nonexistent refuses project key | FAIL | project key 404 |
| 26 | gate | GET /v1/replay-runs/nonexistent accepts capture/admin token | PASS | capture 404, admin 404 |
| 27 | gate | GET /v1/promotions/nonexistent refuses no-auth | FAIL | no-auth 404 keys=error bodylen=21 |
| 28 | gate | GET /v1/promotions/nonexistent refuses project key | FAIL | project key 404 |
| 29 | gate | GET /v1/promotions/nonexistent accepts capture/admin token | PASS | capture 404, admin 404 |
| 30 | gate | GET /v1/canaries/nonexistent refuses no-auth | FAIL | no-auth 404 keys=error bodylen=21 |
| 31 | gate | GET /v1/canaries/nonexistent refuses project key | FAIL | project key 404 |
| 32 | gate | GET /v1/canaries/nonexistent accepts capture/admin token | PASS | capture 404, admin 404 |
| 33 | gate | GET /v1/oob?token=gl-00000000000000000000000000000000 refuses no-auth | PASS | no-auth 401 keys=error bodylen=24 |
| 34 | gate | GET /v1/oob?token=gl-00000000000000000000000000000000 refuses project key | PASS | project key 403 |
| 35 | gate | GET /v1/oob?token=gl-00000000000000000000000000000000 accepts capture/admin token | PASS | capture 200, admin 200 |
| 36 | gate | GET /v1/canaries/nonexistent/stats refuses no-auth | PASS | no-auth 401 keys=error bodylen=24 |
| 37 | gate | GET /v1/canaries/nonexistent/stats refuses project key | PASS | project key 401 |
| 38 | gate | GET /v1/canaries/nonexistent/stats accepts capture/admin token | PASS | capture 404, admin 401 (admin token gets 401 — see FAIL #6) |
| 39 | gate | GET /v1/canaries/nonexistent/route?key=x refuses no-auth | PASS | no-auth 401 keys=error bodylen=24 |
| 40 | gate | GET /v1/canaries/nonexistent/route?key=x refuses project key | PASS | project key 401 |
| 41 | gate | GET /v1/canaries/nonexistent/route?key=x accepts capture/admin token | PASS | capture 404, admin 401 (admin token gets 401 — see FAIL #6) |
| 42 | gate | POST /v1/capture refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 43 | gate | POST /v1/capture refuses project key | PASS | 401 {"error":"unauthorized"} |
| 44 | gate | POST /v1/canaries refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 45 | gate | POST /v1/canaries refuses project key | PASS | 401 {"error":"unauthorized"} |
| 46 | gate | POST /v1/canaries/nonexistent/observe refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 47 | gate | POST /v1/canaries/nonexistent/observe refuses project key | PASS | 401 {"error":"unauthorized"} |
| 48 | gate | POST /v1/canaries/nonexistent/advance refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 49 | gate | POST /v1/canaries/nonexistent/advance refuses project key | PASS | 401 {"error":"unauthorized"} |
| 50 | gate | POST /v1/canaries/nonexistent/rollback refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 51 | gate | POST /v1/canaries/nonexistent/rollback refuses project key | PASS | 401 {"error":"unauthorized"} |
| 52 | gate | POST /v1/canaries/nonexistent/samples refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 53 | gate | POST /v1/canaries/nonexistent/samples refuses project key | PASS | 401 {"error":"unauthorized"} |
| 54 | gate | PUT /v1/fixtures/gl-00000000000000000000000000000000 refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 55 | gate | PUT /v1/fixtures/gl-00000000000000000000000000000000 refuses project key | PASS | 403 {"error":"this endpoint is not available to project API keys"} |
| 56 | gate | PUT /v1/mcp/e2e-nonexistent-key/scenario refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 57 | gate | PUT /v1/mcp/e2e-nonexistent-key/scenario refuses project key | PASS | 403 {"error":"this endpoint is not available to project API keys"} |
| 58 | gate | DELETE /v1/mcp/e2e-nonexistent-key/scenario refuses no-auth | PASS | 401 {"error":"unauthorized"} |
| 59 | gate | DELETE /v1/mcp/e2e-nonexistent-key/scenario refuses project key | PASS | 403 {"error":"this endpoint is not available to project API keys"} |
| 60 | gate | POST /v1/capture with admin token (invalid body) -> not 401 | FAIL | 401 {"error":"unauthorized"} |
| 61 | gate | ALL /v1/canaries/:id/proxy refuses bad x-gatelane-token | PASS | 401 |
| 62 | gate | GET /v1/mcp/:key -> 405 | PASS | 405 |
| 63 | prompts | v1 POST create text v1 | PASS | 200 v=1 labels=latest,production tags=t1,t2 |
| 64 | prompts | v1 POST create text v2 (new version) | PASS | 200 v=2 labels=staging,latest tags=t1,t2 |
| 65 | prompts | v1 tags persist on new version when omitted | PASS | tags=["t1","t2"] |
| 66 | prompts | v1 GET default -> production version | PASS | 200 v=1 |
| 67 | prompts | v1 GET label=latest | PASS | v=2 |
| 68 | prompts | v1 GET label=staging | PASS | v=2 |
| 69 | prompts | v1 GET version=1 | PASS | v=1 cfg={"temperature":0.1} |
| 70 | prompts | v1 GET missing label -> 404 | PASS | 404 |
| 71 | prompts | v1 GET missing version -> 404 | PASS | 404 |
| 72 | prompts | v1 GET version+label -> 400 | PASS | 400 |
| 73 | prompts | v1 GET version=abc -> 400 | PASS | 400 |
| 74 | prompts | v1 PATCH move production to v2 | PASS | 200 labels=production,staging,latest |
| 75 | prompts | v1 GET default follows moved production | PASS | v=2 |
| 76 | prompts | v1 v1 lost production after move | PASS | labels= |
| 77 | prompts | v1 PATCH newLabels=[latest] -> 400 | PASS | 400 |
| 78 | prompts | v1 PATCH removeLabels | PASS | labels=production,latest |
| 79 | prompts | v1 PATCH missing version -> 404 | PASS | 404 |
| 80 | prompts | v1 GET /versions | PASS | 200 n=2 |
| 81 | prompts | v1 GET list ?name= | PASS | 200 {"name":"e2e-mxd7v1c4-text-v1","type":"text","versions":[1,2],"labels":["latest","production"],"tags":["t1","t2"],"lastUpdatedAt":"2026-12-07T11:58:20.568Z","lastConfig":{}} |
| 82 | prompts | v1 GET list ?tag= | PASS | n=1 |
| 83 | prompts | v1 GET list ?label= | PASS | n=1 |
| 84 | prompts | v1 GET list limit=0 -> 400 | PASS | 400 |
| 85 | prompts | v1 POST create chat with placeholder | PASS | 200 {"id":"3034ce54-7922-449b-ab5c-612cd4a0d108","name":"e2e-mxd7v1c4-chat-v1","version":1,"type":"chat","prompt":[{"role":"system","content":"You are {{role}}"},{"type":"placeholder","name":"history"},{" |
| 86 | prompts | v1 type change chat->text -> 400 | PASS | 400 |
| 87 | prompts | v1 chat message without content -> 400 | PASS | 400 |
| 88 | prompts | v1 text prompt non-string -> 400 | PASS | 400 |
| 89 | prompts | v1 empty name -> 400 | PASS | 400 |
| 90 | prompts | v1 create with label latest -> 400 | PASS | 400 |
| 91 | prompts | v1 malformed JSON -> 400 | PASS | 400 {"error":"Expected property name or '}' in JSON at position 1 (line 1 column 2)"} |
| 92 | prompts | v1 no auth -> 401 | PASS | 401 |
| 93 | prompts | v2 POST create text v1 | PASS | 200 v=1 labels=latest,production tags=t1,t2 |
| 94 | prompts | v2 POST create text v2 (new version) | PASS | 200 v=2 labels=staging,latest tags=t1,t2 |
| 95 | prompts | v2 tags persist on new version when omitted | PASS | tags=["t1","t2"] |
| 96 | prompts | v2 GET default -> production version | PASS | 200 v=1 |
| 97 | prompts | v2 GET label=latest | PASS | v=2 |
| 98 | prompts | v2 GET label=staging | PASS | v=2 |
| 99 | prompts | v2 GET version=1 | PASS | v=1 cfg={"temperature":0.1} |
| 100 | prompts | v2 GET missing label -> 404 | PASS | 404 |
| 101 | prompts | v2 GET missing version -> 404 | PASS | 404 |
| 102 | prompts | v2 GET version+label -> 400 | PASS | 400 |
| 103 | prompts | v2 GET version=abc -> 400 | PASS | 400 |
| 104 | prompts | v2 PATCH move production to v2 | PASS | 200 labels=production,staging,latest |
| 105 | prompts | v2 GET default follows moved production | PASS | v=2 |
| 106 | prompts | v2 v1 lost production after move | PASS | labels= |
| 107 | prompts | v2 PATCH newLabels=[latest] -> 400 | PASS | 400 |
| 108 | prompts | v2 PATCH removeLabels | PASS | labels=production,latest |
| 109 | prompts | v2 PATCH missing version -> 404 | PASS | 404 |
| 110 | prompts | v2 GET /versions | PASS | 200 n=2 |
| 111 | prompts | v2 GET list ?name= | PASS | 200 {"name":"e2e-mxd7v1c4-text-v2","type":"text","versions":[1,2],"labels":["latest","production"],"tags":["t1","t2"],"lastUpdatedAt":"2026-12-07T11:58:30.500Z","lastConfig":{}} |
| 112 | prompts | v2 GET list ?tag= | PASS | n=2 |
| 113 | prompts | v2 GET list ?label= | PASS | n=3 |
| 114 | prompts | v2 GET list limit=0 -> 400 | PASS | 400 |
| 115 | prompts | v2 POST create chat with placeholder | PASS | 200 {"id":"5132404c-0ce3-4d13-93fa-9f4d34c0ead4","name":"e2e-mxd7v1c4-chat-v2","version":1,"type":"chat","prompt":[{"role":"system","content":"You are {{role}}"},{"type":"placeholder","name":"history"},{" |
| 116 | prompts | v2 type change chat->text -> 400 | PASS | 400 |
| 117 | prompts | v2 chat message without content -> 400 | PASS | 400 |
| 118 | prompts | v2 text prompt non-string -> 400 | PASS | 400 |
| 119 | prompts | v2 empty name -> 400 | PASS | 400 |
| 120 | prompts | v2 create with label latest -> 400 | PASS | 400 |
| 121 | prompts | v2 malformed JSON -> 400 | PASS | 400 {"error":"Expected property name or '}' in JSON at position 1 (line 1 column 2)"} |
| 122 | prompts | v2 no auth -> 401 | PASS | 401 |
| 123 | prompts | create folder-style name | PASS | 200 |
| 124 | prompts | GET folder name URL-encoded | PASS | 200 {"id":"5d74d767-db42-43c1-a972-b8ccd968bdbe","name":"e2e-mxd7v1c4/folder/sub","version":1,"type":"te |
| 125 | prompts | GET folder name /versions | PASS | 200 |
| 126 | prompts | create prompt with references | PASS | 200 |
| 127 | prompts | GET resolves references (label + version) | PASS | prompt="A[CHILD-v1] B[CHILD-v2]" graph={"root":{"name":"e2e-mxd7v1c4-parent","version":1},"dependencies":[{"parent":{"name":"e2e-mxd7v1c4-parent","version":1},"child":{"name":"e2e-mxd7v1c4-child","version":1}},{"parent": |
| 128 | prompts | GET resolve=false keeps raw tags | PASS | "A[@@@langfusePrompt:name=e2e-mxd7v1c4-child\|label=production@@@] B[@@@langfusePrompt:name=e2e-mxd7v |
| 129 | prompts | circular reference -> 400 | PASS | 400 {"error":"circular prompt reference: e2e-mxd7v1c4-cyc1@1 → e2e-mxd7v1c4-cyc2@1 → e2e-mxd7v1c4-cyc1@1"} |
| 130 | prompts | dangling reference -> 4xx (not 500) | PASS | 404 {"error":"prompt \"e2e-mxd7v1c4-does-not-exist\" has no version labeled \"production\""} |
| 131 | prompts | reference to a chat prompt -> 400 | PASS | 400 {"error":"prompt reference \"e2e-mxd7v1c4-chat-v1\" must point at a text prompt"} |
| 132 | prompts | chat prompt message content resolves reference | PASS | [{"role":"system","content":"S:CHILD-v1"}] |
| 133 | prompts | v1 list pagination (5 items, limit 2) | PASS | meta={"page":1,"limit":2,"totalItems":5,"totalPages":3} names=5/5 |
| 134 | prompts | v3 list cursor pagination | PASS | n=5 status=200 |
| 135 | prompts | v3 list fields latest/production | PASS | {"name":"e2e-mxd7v1c4-text-v1","type":"text","tags":["t1","t2"],"latestVersion":2,"latestVersionCreatedAt":"2026-12-07T11:58:16.379Z","productionVersion":2,"productionVersionCreatedAt":"2026-12-07T11: |
| 136 | prompts | v3 filter starts with | PASS | 200 n=5 |
| 137 | prompts | v3 bad filter -> 400 | PASS | 400 |
| 138 | prompts | v3 bad cursor -> 400 | PASS | 400 |
| 139 | prompts | isolation: nc cannot GET e2e prompt | PASS | 404 |
| 140 | prompts | isolation: nc list does not show e2e prompt | PASS | 200 n=0 |
| 141 | prompts | isolation: nc v3 does not show e2e prompt | PASS | 200 |
| 142 | prompts | isolation: nc DELETE of e2e prompt -> 404 | PASS | 404 |
| 143 | prompts | isolation: qpq cannot GET e2e prompt | PASS | 404 |
| 144 | prompts | isolation: qpq list does not show e2e prompt | PASS | 200 n=0 |
| 145 | prompts | isolation: qpq v3 does not show e2e prompt | PASS | 200 |
| 146 | prompts | isolation: qpq DELETE of e2e prompt -> 404 | PASS | 404 |
| 147 | prompts | isolation: e2e cannot GET default's prompt | SKIP | default has no prompts |
| 148 | prompts | DELETE ?version= | PASS | 204 |
| 149 | prompts | latest moves to v2 after deleting v3 | PASS | v=2 |
| 150 | prompts | DELETE ?label= | PASS | 204 |
| 151 | prompts | only v1 left | PASS | [1] |
| 152 | prompts | DELETE missing version -> 404 | PASS | 404 |
| 153 | prompts | v2 DELETE all versions | PASS | 204 |
| 154 | prompts | deleted prompt -> 404 | PASS | 404 |
| 155 | prompts | recreate after delete -> v1, no stale tags | PASS | v=1 tags= |
| 156 | prompts | 5 concurrent creates of same name all succeed with distinct versions | PASS | statuses=200,200,200,200,200 versions=1,2,3,4,5 |
| 157 | protected-labels | project key cannot protect a label (403) | PASS | 403 |
| 158 | protected-labels | admin (X-Gatelane-Project: e2e-check) protects label | PASS | 201 {"labels":["e2e-prot"]} |
| 159 | protected-labels | protected label scoped to project (not visible in default) | PASS | {"labels":[],"admin":false} |
| 160 | protected-labels | protect 'latest' -> 400 | PASS | 400 |
| 161 | protected-labels | project key create with protected label -> 403 | PASS | 403 |
| 162 | protected-labels | admin create with protected label | PASS | 200 |
| 163 | protected-labels | project key PATCH move protected label -> 403 | PASS | 403 |
| 164 | protected-labels | project key PATCH remove protected label -> 403 | PASS | 403 |
| 165 | protected-labels | project key DELETE version carrying protected label -> 403 | PASS | 403 |
| 166 | protected-labels | project key DELETE ?label=<protected> -> 403 | PASS | 403 |
| 167 | protected-labels | project key DELETE all versions incl. protected -> 403 | PASS | 403 |
| 168 | protected-labels | project key DELETE ?label=<unprotected label on protected version> must not remove protected version | FAIL | delete 204; GET label=e2e-prot afterwards 404 |
| 169 | protected-labels | project key DELETE ?label=latest on protected version must be refused | FAIL | delete 204; GET label=e2e-prot afterwards 404 |
| 170 | protected-labels | project key cannot unprotect (403) | PASS | 403 |
| 171 | protected-labels | admin unprotects (204) | PASS | 204 |
| 172 | protected-labels | GET protected labels reports admin:true for admin | PASS | {"labels":[],"admin":true} |
| 173 | automations | http (non-localhost) url -> 400 | PASS | 400 |
| 174 | automations | bad events -> 400 | PASS | 400 |
| 175 | automations | reserved header -> 400 | PASS | 400 |
| 176 | automations | github-dispatch bad repo -> 400 | PASS | 400 |
| 177 | automations | github-dispatch no token -> 400 | PASS | 400 |
| 178 | automations | create webhook automation returns secret once | PASS | 201 keys=id,name,events,promptNames,enabled,action,lastExecution,createdAt,updatedAt,secret |
| 179 | automations | list automations hides secret | PASS | found=true |
| 180 | automations | automation not visible from default project | PASS | 200 |
| 181 | automations | executions of e2e automation -> 404 from default | PASS | 404 |
| 182 | automations | PATCH e2e automation from default -> 404 | PASS | 404 |
| 183 | automations | github-dispatch create never returns token | PASS | 201 preview=ghp_…7890 |
| 184 | automations | rotate-secret on github-dispatch -> 400 | PASS | 400 |
| 185 | automations | executions logged for create/update/delete | PASS | created:v1:success,created:v2:success,deleted:v1:success,updated:v1:success,updated:v1:success,updated:v2:success |
| 186 | automations | executions succeeded against webhook.site | PASS | success/200/,success/200/,success/200/,success/200/,success/200/,success/200/ |
| 187 | automations | label move fires updated for v2 and for v1 (lost production) | PASS | two v1 updates are expected (v2 create moved `latest` off v1; PATCH moved `production` off v1); created:v1:success,created:v2:success,deleted:v1:success,updated:v1:success,updated:v1:success,updated:v2:success |
| 188 | automations | promptNames filter: unwatched prompt not delivered | PASS |  |
| 189 | automations | webhook signature verifies (t=,v1= HMAC-SHA256) | PASS | hdr=t=1796644806,v1=f7cc501b115f97... |
| 190 | automations | webhook custom header delivered | PASS |  |
| 191 | automations | payload Langfuse shape (type prompt-version, prompt.name/version) | PASS | {"id":"97a1230d-e91f-4313-8c2f-395c610d4042","timestamp":"2026-12-07T12:00:06.947Z","type":"prompt-version","apiVersion":"v1","action":"created","prompt":{"id":"69ce2133-9848-4cf4-8dcf-77edabd2765d"," |
| 192 | automations | payload prompt.projectId is the real project id | FAIL | projectId=gatelane |
| 193 | automations | POST /test delivers | PASS | {"status":"success","httpStatus":200,"error":null,"attempts":1} |
| 194 | automations | rotate-secret returns new secret | PASS | 200 |
| 195 | automations | PATCH enabled=false + rename | PASS | 200 |
| 196 | automations | disabled automation does not fire | PASS | 7->7 |
| 197 | automations | PATCH events=[] -> 400 | PASS | 400 |
| 198 | automations | PATCH missing -> 404 | PASS | 404 |
| 199 | automations | DELETE from other project does not delete | PASS | status 204 |
| 200 | automations | DELETE automation | PASS | 204 |
| 201 | automations | executions gone after delete -> 404 | PASS | 404 |
| 202 | llm-connections | PUT create connection (api/public) | PASS | 200 {"id":"37136734-1172-4b23-a9d6-e8210e4b0506","provider":"e2e-openai-mxd7ymt4","adapter":"openai","displaySecretKey":"...ZZQX","baseURL":null,"customModels":["e2e-custom-model"],"withDefaultModels":tru |
| 203 | llm-connections | PUT response hides secretKey and header values | PASS |  |
| 204 | llm-connections | GET list (v1) includes connection, no secrets | PASS | 200 total=1 |
| 205 | llm-connections | GET list pagination meta | PASS | {"page":1,"limit":1,"totalItems":1,"totalPages":1} |
| 206 | llm-connections | GET /models includes custom + defaults | PASS | n=30 |
| 207 | llm-connections | GET /models by provider name | PASS | 200 |
| 208 | llm-connections | PUT upsert same provider keeps id, updates fields | PASS | 200 id same=true |
| 209 | llm-connections | withDefaultModels=false -> only custom models | PASS | ["only-this"] |
| 210 | llm-connections | validation: missing provider -> 400 | PASS | 400 {"error":"provider is required (a name for this connection, at most 100 characters)"} |
| 211 | llm-connections | validation: bad adapter -> 400 | PASS | 400 {"error":"adapter must be one of openai, anthropic, google-ai-studio"} |
| 212 | llm-connections | validation: missing secretKey -> 400 | PASS | 400 {"error":"secretKey is required"} |
| 213 | llm-connections | validation: bad baseURL -> 400 | PASS | 400 {"error":"baseURL must be an absolute URL"} |
| 214 | llm-connections | validation: bad customModels -> 400 | PASS | 400 {"error":"customModels must be an array of model names"} |
| 215 | llm-connections | validation: bad extraHeaders -> 400 | PASS | 400 {"error":"extraHeaders must be an object of strings"} |
| 216 | llm-connections | validation: malformed JSON -> 400 | PASS | 400 |
| 217 | llm-connections | isolation: default does not list e2e connection | PASS | 200 |
| 218 | llm-connections | isolation: quidproquo /models of e2e connection -> 404 | PASS | 404 |
| 219 | llm-connections | isolation: default DELETE of e2e connection -> 404 | PASS | 404 |
| 220 | llm-connections | no auth -> 401 | PASS | 401 |
| 221 | playground | GET /playground/config lists connection with models, no secrets | PASS | 200 provider=mock configured=true |
| 222 | playground | run with fake key -> 502 with upstream error | PASS | 502 err=HTTP 401: {   "error": {     "message": "Incorrect API key provided: sk-e2efa************ZZQX. You can find your API key |
| 223 | playground | upstream error does not echo the API key | PASS | suffix present (masked by provider) |
| 224 | playground | variables compiled into messages | PASS | [{"role":"user","content":"hi there"}] |
| 225 | playground | stream run with fake key -> SSE error event | PASS | 200 data: {"type":"error","output":null,"toolCalls":[],"model":"gpt-4o-mini","provider":"e2e-openai-mxd7ymt4","messages":[{"role":"user","content":"hi"}], |
| 226 | playground | unknown connection -> 400 | PASS | 400 |
| 227 | playground | empty messages -> 400 | PASS | 400 |
| 228 | playground | bad role -> 400 | PASS | 400 |
| 229 | playground | temperature out of range -> 400 | PASS | 400 |
| 230 | playground | bad tool name -> 400 | PASS | 400 |
| 231 | playground | toolChoice not in tools -> 400 | PASS | 400 |
| 232 | playground | dangling prompt reference -> 400 | PASS | 400 {"error":"prompt reference: prompt \"e2e-missing-ref\" has no version labeled \"production\""} |
| 233 | playground | placeholder fill not array -> 400 | PASS | 400 |
| 234 | playground | trace:true returns traceId on error | PASS | 502 traceId=5dc2a443d54948e69fddc5f9baef51e1 |
| 235 | playground | run without provider uses env provider (mock) | PASS | 200 {"output":"{\"candidate\":\"playground\",\"model\":\"mock-model\",\"seed\":0,\"quality\":0.6000000000000001,\"messages_c |
| 236 | playground | no auth -> 401 | PASS | 401 |
| 237 | llm-connections | DELETE connection | PASS | 200 |
| 238 | llm-connections | DELETE again -> 404 | PASS | 404 |
| 239 | sdk | langfuse.createPrompt (text) | PASS | v=1 |
| 240 | sdk | langfuse.getPrompt default -> production | PASS | v=1 |
| 241 | sdk | TextPromptClient.compile | PASS | Hello Ann, you are 3 |
| 242 | sdk | prompt.config passthrough | PASS | {"model":"gpt-4o-mini"} |
| 243 | sdk | getPrompt by version | PASS | v=2 |
| 244 | sdk | getPrompt by label | PASS | v=2 |
| 245 | sdk | getPrompt label=latest | PASS | v=2 |
| 246 | sdk | getPrompt missing label throws | PASS | Internal error while fetching prompt |
| 247 | sdk | getPrompt fallback for missing prompt | PASS |  |
| 248 | sdk | langfuse.updatePrompt moves production | PASS |  |
| 249 | sdk | ChatPromptClient.compile with placeholders | PASS | [{"role":"system","content":"Sys bot"},{"role":"user","content":"earlier"},{"role":"assistant","content":"ok"},{"role":"user","content":"why?"}] |
| 250 | sdk | generation linked to prompt (promptName/promptVersion stored) | PASS | status 200 keys=model,modelParameters,costDetails,costUsd,promptName,promptVersion promptName=e2e-sdk-mxd800t3 promptVersion=2 |
| 251 | model-prices | built-in price applied to gpt-4o-mini generation | PASS | cost=0.00045 |
| 252 | prompts | GET /prompts/:name/metrics counts linked generation | PASS | 200 [{"version":2,"generations":1,"medianLatencyMs":null,"tokensIn":1000,"tokensOut":500,"costUsd":0.00045,"scores":[],"firstSeen":"2026-12-07T12:02:11.180Z","lastSeen":"2026-12-07T12:02:11.180Z"}] |
| 253 | prompts | metrics isolated (default sees none) | PASS | 200 |
| 254 | model-prices | GET /model-prices | PASS | 200 n=2 |
| 255 | model-prices | project key cannot create shared price (403) | PASS | 403 |
| 256 | model-prices | invalid regex -> 400 | PASS | 400 |
| 257 | model-prices | negative price -> 400 | PASS | 400 |
| 258 | model-prices | invalid startDate -> 400 | FAIL | 201 (if 201 a garbage start_date was stored) |
| 259 | model-prices | create project price | PASS | 201 |
| 260 | model-prices | admin creates shared price (fake model) | PASS | 201 |
| 261 | model-prices | default project sees shared price, not e2e project price | PASS |  |
| 262 | model-prices | other project / project key cannot delete (price still present) | PASS |  |
| 263 | model-prices | project price wins over shared (cost = 1000*1000/1e6 + 500*2000/1e6 = 2) | PASS | cost=2 |
| 264 | model-prices | shared price applies when no project price matches (0.0015) | PASS | cost=0.0015 |
| 265 | model-prices | explicit SDK cost not overridden | FAIL | cost missing because the SDK's concurrent generation-create/-update lost the create (see FAIL #3); raw ingestion with usage.totalCost keeps 0.123 |
| 266 | model-prices | DELETE prices (shared removed by admin) | PASS | left=0 |
| 267 | sdk | SDK cache serves cached version within TTL; ttl=0 refetches | PASS | a=1 b=1 c=2 |
| 268 | playground | anthropic adapter with fake key -> 502, no key echo | PASS | 502 HTTP 401: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"req |
| 269 | playground | trace:true on error stores ERROR generation (env playground, promptName linked) in e2e-check | PASS | 200 env=playground level=ERROR prompt=e2e-pg |
| 270 | playground | stored trace has no API key | PASS |  |
| 271 | playground | playground trace not visible from default | PASS | 404 |
| 272 | sdk | Langfuse GET /api/public/traces/:id (fetchTrace) available | SKIP | 404: route not implemented, but README does not claim it (only POST legacy writes). Noted, not counted as FAIL |

## Failures

### 1. Read-only replay/canary routes need no authentication and are open to project keys (instance-wide data)
- **Severity: high**
- **Repro:**
  ```
  curl -s $GATELANE_URL/v1/captures?limit=1           # no Authorization header -> 200 {"captures":[...]}
  curl -s $GATELANE_URL/v1/audit-log                  # 200 {"entries":[...]}
  curl -s -u "$E2E_PK:$E2E_SK" $GATELANE_URL/v1/replay-runs   # project key -> 200
  ```
  The same happens on `GET /v1/replay-runs/:id`, `/v1/promotions`, `/v1/promotions/:id`, `/v1/canaries`, `/v1/canaries/:id`, `/v1/datasets` and `/v1/datasets/:id`. Unknown ids return 404 with no auth at all, so these routes also let anyone check whether an id exists.
- **Expected:** README.md:100 says "The gate features (captures, canaries, replay, OOB, MCP fixtures) stay instance-wide: project keys get 403 there". So the expected result is 401 without a token, 403 for a project key, and 200 only for the capture or admin token. That is how `/v1/oob` and `/v1/fixtures` PUT already behave.
- **Actual:** 200 (or 404) for anyone. The tables are empty right now (`[]`), but captures hold raw prompts and responses for every project, and the audit log holds actions across the whole instance. Everything becomes public as soon as the gate features are used.
- **Suspected location:** `apps/worker/src/replay-api.ts:26-90`: none of the `replayApi.get(...)` handlers has `requireToken` or any auth check. Same for `apps/worker/src/canary-api.ts:42-75` (`GET /datasets`, `/canaries`, `/canaries/:id`). Only the POST handlers call `requireAuth`.

### 2. Protected prompt labels can be deleted with a project key by deleting through another label
- **Severity: medium** (bypasses the admin-only protection, which is a security control on production prompts)
- **Repro** (in `e2e-check`):
  1. Admin: `POST /v1/prompt-protected-labels {"label":"e2e-prot"}` with `X-Gatelane-Project: e2e-check`.
  2. Admin: `POST /v1/prompts {"name":"P","prompt":"v1","labels":["e2e-prot","other"]}`.
  3. Project key: `DELETE /v1/prompts/P?label=other` returns **204**.
  4. `GET /v1/prompts/P?label=e2e-prot` returns **404**: the protected version is gone.

  Variant: a prompt whose only (latest) version carries `e2e-prot`, then project key `DELETE /v1/prompts/P2?label=latest` returns 204, and the protected version is deleted.
  These are refused correctly (403): `?label=e2e-prot`, `?version=1`, delete-all, and PATCH add/remove of the protected label.
- **Expected:** 403, because the delete removes a version that carries a protected label.
- **Actual:** 204, and the protected version is deleted.
- **Suspected location:** `apps/worker/src/prompts-store.ts:478`. `labelsOfVersions` returns only `[opts.label]` for a delete by label, not every label on the version that label resolves to (including `latest`). It is called from `prompts-api.ts:139`.

### 3. Concurrent ingestion batches for the same observation lose data (Langfuse SDK loses generation name, model, usage and cost)
- **Severity: medium** (found through the SDK cost and prompt-link flow. It is in the tracing store, outside this area, but it breaks "cost of a new generation trace" when the SDK sends `generation-create` and `generation-update` as separate, overlapping requests, for example with `flushAt: 1`, which is common in serverless)
- **Repro:**
  ```js
  const lf = new Langfuse({ publicKey, secretKey, baseUrl, flushAt: 1 });
  const t = lf.trace({ name: "x" });
  t.generation({ name: "explicit", model: "gpt-4o-mini", usage: { input: 1000, output: 500, totalCost: 0.123 } }).end();
  await lf.flushAsync();
  // GET /v1/traces/<t.id> -> observation name=null model=null usage={input:null,...} costUsd=null
  ```
  Both ingestion requests return 207 with all events successful. The reverse race also happens: sending the create and update batches concurrently with raw `fetch` (`Promise.all`) lost the update's `endTime` in 8 of 8 runs (`endTime: null`). Sending them one after the other works.
- **Expected:** fields from both events are merged, whatever order they arrive in, as in Langfuse.
- **Actual:** last write wins with a stale snapshot. One event's fields are silently dropped.
- **Suspected location:** `apps/worker/src/tracing-store.ts:190-219` (`upsertObservation`): it does `SELECT * FROM observations WHERE id=?`, merges in JS, then `INSERT OR REPLACE`. There is no atomic merge, so concurrent upserts overwrite each other.

### 4. Prompt automation webhook payload has `prompt.projectId: "gatelane"` instead of the real project
- **Severity: low**
- **Repro:** create a webhook automation in `e2e-check` (URL https://webhook.site/…), then create a prompt it watches. The delivered body has `"projectId":"gatelane"`. The signature verifies, the custom header arrives, and the rest of the Langfuse shape is correct.
- **Expected:** `"projectId":"e2e-check"`. Since multi-project (M2), receivers need this to tell projects apart.
- **Actual:** the hard-coded string `"gatelane"`.
- **Suspected location:** `apps/worker/src/prompt-automations.ts:74` (`promptPayload`). `dispatchPromptEvents` has `projectId` but does not pass it in.

### 5. Model price `startDate` is not validated; a malformed date is stored and the price silently never applies
- **Severity: low**
- **Repro:** `POST /v1/model-prices {"modelPattern":"e2e-never-match-zz","inputPerMillion":1,"startDate":"not-a-date"}` returns **201**.
- **Expected:** 400 (`startDate must be an ISO 8601 timestamp`).
- **Actual:** stored as-is. `pricing.ts:32` compares `start_date <= at` as strings, so `"not-a-date"` sorts after every ISO timestamp and the price never takes effect. Nothing tells the user.
- **Suspected location:** `apps/worker/src/eval-api.ts:88` (`s(b.startDate)` with no check).

### 6. The admin token is refused by `/v1/capture` and every canary endpoint (only the capture token works)
- **Severity: low** (inconsistent, not a security hole)
- **Repro:** `POST /v1/capture` with `Authorization: Bearer $GATELANE_ADMIN_TOKEN` returns 401. `GET /v1/canaries/:id/stats` and `/route` with the admin token also return 401, while the capture token gets 404 for an unknown id.
- **Expected:** README.md:100 and the `auth.ts` header describe the capture and admin tokens as the instance-wide tokens, and `/v1/oob` plus the MCP scenario routes (`requireToken`) accept both.
- **Actual:** these routes compare against `GATELANE_CAPTURE_TOKEN` only.
- **Suspected location:** `apps/worker/src/capture-endpoint.ts:8-9`, `apps/worker/src/canary-api.ts:7-10` (`requireAuth`), `apps/worker/src/canary-split.ts:44-48` (`authed`). They don't use `requireToken` from `auth.ts`.

## Other observations (not counted as FAIL)
- `GET /api/public/traces/:id` (Langfuse SDK `fetchTrace`) returns 404 because the route is not implemented. The README only claims the legacy POST/PATCH writes, so this is noted as SKIP.
- When a prompt label moves, `updated` events go to the version that gained the label and to the one that lost it. Creating a new version also sends `updated` for the previous version, because `latest` moves off it. This looks intended.
- Concurrent creates of the same prompt name (5 in parallel) all succeeded with distinct versions 1–5.
- With a fake key, the OpenAI upstream error that the playground passes through contains a masked key (`sk-e2efa************ZZQX`). The full key never appears in responses or stored traces.
- `DELETE /v1/model-prices/:id` returns 204 even when nothing was deleted (wrong project or unknown id). No data is affected.
