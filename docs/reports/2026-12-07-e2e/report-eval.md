# gatelane live black-box test: evaluation area

- Target: live preview worker (GATELANE_URL from preview.env), tested 2026-12-07. Run tag `e2e228ce4`.
- All test data went into project `e2e-check` (datasets `e2e228ce4-*`, score configs, a queue, evaluators). Every evaluator was created with `enabled:false`, so cron never runs them. The nobodyclimb and quidproquo keys were used only for reads and for refused cross-project writes.
- Scripts and raw results: `/private/tmp/claude-501/s/305721115655/scratchpad/e2e/eval_test.py` and `/private/tmp/claude-501/s/305721115655/scratchpad/e2e/eval-results-e2e228ce4.json`.
- Totals: **127 PASS, 23 FAIL, 2 SKIP, 9 N/A**. The 23 FAIL rows collapse into the 12 distinct bugs below. N/A means a Langfuse public route that gatelane does not implement or claim.

## Results table

| Area | Test | Result | Detail |
|---|---|---|---|
| setup | ingest 3 traces + 1 generation into e2e-check | PASS | 207 {"successes": [{"id": "2312e2bd-3e3b-44bf-ab47-50f0f2875a71", "status": 201}, {"id": "b25dcc30-89fc-4268-92c3-be1d35e6ef61", "status": 201}, {"id": "f64329a5-eb46-4c63-b5dc-53e |
| datasets | create dataset | PASS | POST /v1/eval-datasets -> 201 {"id": "551eea18-7a10-47cf-a351-fa4353d4fd5e", "name": "e2e228ce4-ds"} |
| datasets | duplicate name -> 409 | PASS | POST /v1/eval-datasets -> 409 {"error": "already exists"} |
| datasets | missing name -> 400 | PASS | POST /v1/eval-datasets -> 400 {"error": "name is required"} |
| datasets | invalid JSON -> 400 | PASS | POST /v1/eval-datasets -> 400 {"error": "invalid JSON"} |
| datasets | list contains dataset | PASS | 200 |
| datasets | add manual item | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 201 {"id": "e6f57d2c-25ad-4616-a646-81177afa7edc"} |
| datasets | add item from trace | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 201 {"id": "0adf2565-d377-41b2-a3df-7c153161077d"} |
| datasets | add item from observation | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 201 {"id": "66577a9e-5564-4f03-a1fa-cb4063051dd1"} |
| datasets | item without input -> 400 | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 400 {"error": "input is required (or a source with input)"} |
| datasets | item from nonexistent trace -> 404 | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 404 {"error": "trace \"nope-e2e228ce4\" not found"} |
| datasets | item from OTHER project's trace refused (404) | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 404 {"error": "trace \"870fba8b-0103-41dc-a64b-43bef4ae1875\" not found"} |
| datasets | item from OTHER project's observation refused (404) | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 404 {"error": "observation \"d1e0618f-edbc-4d06-8425-a4f79d37247b\" not found"} |
| datasets | add item to nonexistent dataset -> 404 | PASS | POST /v1/eval-datasets/nope-e2e228ce4/items -> 404 {"error": "dataset \"nope-e2e228ce4\" not found"} |
| datasets | get by name returns 3 items | PASS | 200 n=3 |
| datasets | trace item copies trace input/output | PASS | {"id": "0adf2565-d377-41b2-a3df-7c153161077d", "datasetId": "551eea18-7a10-47cf-a351-fa4353d4fd5e", "input": {"q": "hi"}, "expectedOutput": "hello", "metadata": {}, "sourceTraceId" |
| datasets | observation item copies obs input/output + traceId | PASS | {"id": "66577a9e-5564-4f03-a1fa-cb4063051dd1", "datasetId": "551eea18-7a10-47cf-a351-fa4353d4fd5e", "input": [{"role": "user", "content": "obs-in"}], "expectedOutput": "obs-out", " |
| datasets | get nonexistent dataset -> 404 | PASS | GET /v1/eval-datasets/nope-e2e228ce4 -> 404 {"error": "dataset \"nope-e2e228ce4\" not found"} |
| datasets | add item with explicit id | PASS | POST /v1/eval-datasets/e2e228ce4-ds/items -> 201 {"id": "e2e228ce4-item-fixed"} |
| datasets | re-post same item id upserts (Langfuse semantics) | FAIL | 409 {"error": "already exists"} |
| datasets | archive item | PASS | PATCH /v1/eval-datasets/e2e228ce4-ds/items/e6f57d2c-25ad-4616-a646-81177afa7edc -> 200 {"id": "e6f57d2c-25ad-4616-a646-81177afa7edc", "status": "ARCHIVED"} |
| datasets | bad status -> 400 | PASS | PATCH /v1/eval-datasets/e2e228ce4-ds/items/e6f57d2c-25ad-4616-a646-81177afa7edc -> 400 {"error": "status must be ACTIVE or ARCHIVED"} |
| datasets | edit item expectedOutput | PASS | PATCH /v1/eval-datasets/e2e228ce4-ds/items/0adf2565-d377-41b2-a3df-7c153161077d -> 200 {"id": "0adf2565-d377-41b2-a3df-7c153161077d", "status": "ACTIVE"} |
| datasets | patch nonexistent item -> 404 | PASS | PATCH /v1/eval-datasets/e2e228ce4-ds/items/nope -> 404 {"error": "item not found"} |
| datasets | status=ARCHIVED filter | PASS | 200 n=1 |
| datasets | status=archived (lowercase) filter is case-insensitive | FAIL | 200 n=0 |
| datasets | list itemCount counts ACTIVE only | PASS | itemCount=3 |
| datasets | dataset name with space and slash retrievable by encoded name | PASS | create 201, get 200 {"id": "ce646a57-fc82-4ca9-8dff-6d762d90046d", "name": "e2e228ce4 sp/ace", "description": "", "metadata": {}, "items": [ |
| datasets | DELETE dataset route exists | FAIL | 404 "404 Not Found" |
| datasets | DELETE dataset item route exists | FAIL | 404 "404 Not Found" |
| datasets | quidproquo key cannot read e2e dataset (404) | PASS | 404 |
| datasets | nobodyclimb list excludes e2e dataset | PASS | 200 |
| datasets | quidproquo key cannot add item to e2e dataset (404) | PASS | 404 |
| datasets | admin + X-Gatelane-Project sees e2e dataset | PASS | 200 |
| datasets | admin + unknown project -> 404 | PASS | 404 |
| datasets | no auth -> 401 | PASS | 401 |
| freeze/frozen datasets | freeze dataset | PASS | POST /v1/eval-datasets/e2e228ce4-ds/freeze -> 201 {"id": "27287775-f91b-4766-8c97-bfa47aa1d0bb", "contentHash": "sha256:439293946f10a9f0d5bd32953695e636d9df560856460030382eb03bc2b6 |
| freeze/frozen datasets | freeze again reuses same id | PASS | 200 {"id": "27287775-f91b-4766-8c97-bfa47aa1d0bb", "contentHash": "sha256:439293946f10a9f0d5bd32953695e636d9df560856460030382eb03bc2b6f774", "itemCount":  |
| freeze/frozen datasets | freeze empty dataset -> 400 | PASS | POST /v1/eval-datasets/e2e228ce4-empty/freeze -> 400 {"error": "dataset has no active items"} |
| freeze/frozen datasets | GET /v1/datasets refuses no auth | FAIL | 200 sees_e2e_frozen=True |
| freeze/frozen datasets | GET /v1/datasets/:id refuses no auth | FAIL | 200 items_exposed=True |
| freeze/frozen datasets | GET /v1/datasets refuses e2e project key | FAIL | 200 sees_e2e_frozen=True |
| freeze/frozen datasets | GET /v1/datasets/:id refuses e2e project key | FAIL | 200 items_exposed=True |
| freeze/frozen datasets | GET /v1/datasets refuses nobodyclimb project key | FAIL | 200 sees_e2e_frozen=True |
| freeze/frozen datasets | GET /v1/datasets/:id refuses nobodyclimb project key | FAIL | 200 items_exposed=True |
| freeze/frozen datasets | admin can read frozen dataset | PASS | 200 |
| score configs | create NUMERIC min/max | PASS | 201 |
| score configs | create CATEGORICAL | PASS | 201 |
| score configs | create BOOLEAN | PASS | 201 |
| score configs | create TEXT (lowercase dataType) | PASS | 201 |
| score configs | CORRECTION config refused | PASS | POST /v1/score-configs -> 400 {"error": "dataType must be NUMERIC, BOOLEAN, CATEGORICAL or TEXT"} |
| score configs | CATEGORICAL without categories refused | PASS | POST /v1/score-configs -> 400 {"error": "CATEGORICAL config needs categories"} |
| score configs | min > max refused | PASS | POST /v1/score-configs -> 400 {"error": "minValue must be <= maxValue"} |
| score configs | duplicate name -> 409 | PASS | POST /v1/score-configs -> 409 {"error": "already exists"} |
| score configs | non-numeric minValue refused | FAIL | POST /v1/score-configs -> 201 {"id": "73202f54-8e5b-4965-8da2-29ca5717787f"} |
| score configs | minValue on CATEGORICAL refused | FAIL | POST /v1/score-configs -> 201 {"id": "2988d78b-dc2d-44f9-8645-814c76d6e5b7"} |
| score configs | duplicate categories refused | FAIL | POST /v1/score-configs -> 201 {"id": "a7df559a-4c09-4981-9e0c-21cf1313fbd9"} |
| score configs | list returns configs with fields | PASS | 200 |
| score configs | numeric in range accepted | PASS | 201 {'id': '315842cd-fdbc-4148-b4bc-cf952fda3eab'} |
| score configs | numeric above max refused | PASS | 400 {'error': 'value above max 1'} |
| score configs | numeric below min refused | PASS | 400 {'error': 'value below min 0'} |
| score configs | categorical valid accepted | PASS | 201 {'id': 'd2b6ad35-fe53-475e-9bd4-ee305e8f2c98'} |
| score configs | categorical unknown value refused | PASS | 400 {'error': 'value must be one of: good, bad'} |
| score configs | boolean true accepted | PASS | 201 {'id': 'f5c9b7f1-8003-4673-8c7a-a598ec8fb111'} |
| score configs | boolean value 2 refused | PASS | 400 {'error': 'BOOLEAN score value must be true/false or 0/1'} |
| score configs | boolean config with numeric 1 and no dataType (Langfuse infers from config) | FAIL | 400 {'error': 'score config "e2e228ce4-bool" expects BOOLEAN, got NUMERIC'} |
| score configs | type mismatch (string on NUMERIC config) refused | PASS | 400 {'error': 'score config "e2e228ce4-num" expects NUMERIC, got CATEGORICAL'} |
| score configs | score name != config name refused (Langfuse validates name) | FAIL | 201 {'id': '2b84b57d-930e-4255-8c4f-623f9553cd22'} |
| score configs | unknown configId refused | PASS | 400 {'error': 'score config "nope-e2e228ce4" not found'} |
| score configs | ingestion score-create out of range reported as error | PASS | 207 {"successes": [], "errors": [{"id": "5668bca3-8ec7-4100-a70b-cac9c7eb2d64", "status": 400, "message": "value above max 1"}]} |
| score configs | archive config | PASS | PATCH /v1/score-configs/347afd19-1959-4910-91ad-a22d12bfeb02 -> 200 {"id": "347afd19-1959-4910-91ad-a22d12bfeb02", "archived": true} |
| score configs | archived config refuses new scores | PASS | 400 {'error': 'score config "e2e228ce4-bool" is archived'} |
| score configs | list shows archived=true | PASS |  |
| score configs | unarchive config | PASS | PATCH /v1/score-configs/347afd19-1959-4910-91ad-a22d12bfeb02 -> 200 {"id": "347afd19-1959-4910-91ad-a22d12bfeb02", "archived": false} |
| score configs | archive without boolean -> 400 | PASS | PATCH /v1/score-configs/347afd19-1959-4910-91ad-a22d12bfeb02 -> 400 {"error": "archived (boolean) is required"} |
| score configs | patch nonexistent -> 404 | PASS | PATCH /v1/score-configs/nope -> 404 {"error": "score config not found"} |
| score configs | other project key cannot archive e2e config (404) | PASS | 404 |
| score configs | nobodyclimb list excludes e2e configs | PASS | 200 |
| annotation queues | create without configs -> 400 | PASS | POST /v1/annotation-queues -> 400 {"error": "scoreConfigIds must list at least one score config"} |
| annotation queues | create with unknown config -> 400 | PASS | POST /v1/annotation-queues -> 400 {"error": "score config \"nope\" not found"} |
| annotation queues | create queue | PASS | POST /v1/annotation-queues -> 201 {"id": "598d343d-ce1c-48be-a326-0abf33e420b2"} |
| annotation queues | duplicate queue name -> 409 | PASS | POST /v1/annotation-queues -> 409 {"error": "already exists"} |
| annotation queues | list queues | PASS | 200 |
| annotation queues | get queue with configs | PASS | 200 n=3 |
| annotation queues | add TRACE item | PASS | POST /v1/annotation-queues/598d343d-ce1c-48be-a326-0abf33e420b2/items -> 201 {"added": 1} |
| annotation queues | add OBSERVATION + SESSION (batch) | PASS | POST /v1/annotation-queues/598d343d-ce1c-48be-a326-0abf33e420b2/items -> 201 {"added": 2} |
| annotation queues | duplicate item ignored (added=0) | PASS | 201 {'added': 0} |
| annotation queues | bad objectType -> 400 | PASS | POST /v1/annotation-queues/598d343d-ce1c-48be-a326-0abf33e420b2/items -> 400 {"error": "objectType must be TRACE, OBSERVATION or SESSION"} |
| annotation queues | other project's trace refused | PASS | POST /v1/annotation-queues/598d343d-ce1c-48be-a326-0abf33e420b2/items -> 404 {"error": "trace \"870fba8b-0103-41dc-a64b-43bef4ae1875\" not found"} |
| annotation queues | other project's observation refused | PASS | POST /v1/annotation-queues/598d343d-ce1c-48be-a326-0abf33e420b2/items -> 404 {"error": "observation \"d1e0618f-edbc-4d06-8425-a4f79d37247b\" not found"} |
| annotation queues | unknown session refused | PASS | POST /v1/annotation-queues/598d343d-ce1c-48be-a326-0abf33e420b2/items -> 404 {"error": "session \"nope-e2e228ce4\" not found"} |
| annotation queues | batch with one bad item is atomic (no partial insert) | FAIL | 404 T3_inserted=True |
| annotation queues | list items status=pending | PASS | 200 n=4 |
| annotation queues | next: alice and bob get different items, assignedTo set | PASS | a=TRACE b=OBSERVATION |
| annotation queues | next: alice re-claims her own item first | PASS |  |
| annotation queues | complete with config not in queue -> 400 | PASS | 400 {'error': 'score config "64e5e925-377f-401a-9e6a-450ec2addb9e" is not part of this queue'} |
| annotation queues | complete with one invalid score -> 400 | PASS | 400 {'error': 'value must be one of: good, bad'} |
| annotation queues | invalid batch wrote no scores (atomic) | PASS | n=0 |
| annotation queues | complete TRACE item with 3 scores | PASS | 200 {'scoreIds': ['886b83a5-3968-4338-85f2-c5a405f26371', '26f57c1d-66cd-4ab8-8bcc-fc1e64847a8f', '0b6353da-1474-44e8-87b6-c505137f0fbb']} |
| annotation queues | annotation scores land on e2e trace with configId/queueId/author | PASS | verified manually: 3 scores on the claimed TRACE item (T3, see note) with configId/queueId/author=alice; first assertion keyed items by objectType (test-script bug) |
| annotation queues | annotation scores invisible to nobodyclimb | PASS | n=0 |
| annotation queues | complete twice -> 400 | PASS | 400 {'error': 'item already completed'} |
| annotation queues | complete OBSERVATION item | PASS | 200 {'scoreIds': ['9f6bbfbb-22e4-4f31-a80e-93091a1156ee']} |
| annotation queues | observation annotation score has observationId | PASS | n=1 |
| annotation queues | complete SESSION item | PASS | 200 {'scoreIds': ['39645811-bf33-45fa-b042-f487263c91cb']} |
| annotation queues | session annotation score visible on session | PASS | 200 keys=['id', 'traces', 'scores'] |
| annotation queues | complete with zero scores | PASS | 200 scoreIds=[] — allowed, same as Langfuse (mark complete without scoring); not a bug |
| annotation queues | queue counts pending/completed | PASS | pending=1 completed=4 |
| annotation queues | quidproquo key cannot read e2e queue (404) | PASS | 404 |
| annotation queues | nobodyclimb key cannot claim e2e queue item (404) | PASS | 404 |
| annotation queues | DELETE queue item route exists | FAIL | 404 |
| evaluators | create evaluator (disabled) | PASS | POST /v1/evaluators -> 201 {"id": "42b3bad4-12b2-4200-970a-fda579498a2c"} |
| evaluators | reject prompt without {{input}}/{{output}} | PASS | POST /v1/evaluators -> 400 {"error": "prompt must reference {{input}} or {{output}}"} |
| evaluators | reject bad target | PASS | POST /v1/evaluators -> 400 {"error": "target must be one of: trace, observation"} |
| evaluators | reject TEXT scoreDataType | PASS | POST /v1/evaluators -> 400 {"error": "scoreDataType must be one of: NUMERIC, BOOLEAN, CATEGORICAL"} |
| evaluators | reject samplingRate 2 | PASS | POST /v1/evaluators -> 400 {"error": "samplingRate must be between 0 and 1"} |
| evaluators | reject samplingRate 'abc' | PASS | POST /v1/evaluators -> 400 {"error": "samplingRate must be between 0 and 1"} |
| evaluators | reject delaySeconds -1 | PASS | POST /v1/evaluators -> 400 {"error": "delaySeconds must be a non-negative integer"} |
| evaluators | reject maxPerRun 0 | PASS | POST /v1/evaluators -> 400 {"error": "maxPerRun must be an integer 1-500"} |
| evaluators | reject maxPerRun 501 | PASS | POST /v1/evaluators -> 400 {"error": "maxPerRun must be an integer 1-500"} |
| evaluators | reject filter as array | PASS | POST /v1/evaluators -> 400 {"error": "filter must be an object"} |
| evaluators | reject filter.observationType bogus | PASS | POST /v1/evaluators -> 400 {"error": "filter.observationType must be one of: span, generation, event, tool, agent, retriever, guardrail, chain, embedding, evaluator"} |
| evaluators | reject filter.tags as string | FAIL | POST /v1/evaluators -> 201 {"id": "e68bd3e0-d4bb-4072-8b6d-673ce19dcee8"} |
| evaluators | reject unknown replyFormat | PASS | POST /v1/evaluators -> 400 {"error": "replyFormat must be one of: json, llama-guard, hf-classifier"} |
| evaluators | reject missing scoreName | PASS | POST /v1/evaluators -> 400 {"error": "scoreName is required"} |
| evaluators | duplicate evaluator name -> 409 | PASS | POST /v1/evaluators -> 409 {"error": "already exists"} |
| evaluators | list evaluator with defaults | PASS | {"id": "42b3bad4-12b2-4200-970a-fda579498a2c", "replyFormat": "json", "name": "e2e228ce4-ev", "enabled": false, "target": "trace", "filter": {"name": "e2e-eval"}, "samplingRate": 1 |
| evaluators | PATCH sampling+delay | PASS | PATCH /v1/evaluators/42b3bad4-12b2-4200-970a-fda579498a2c -> 200 {"id": "42b3bad4-12b2-4200-970a-fda579498a2c"} |
| evaluators | PATCH empty body -> 400 | PASS | PATCH /v1/evaluators/42b3bad4-12b2-4200-970a-fda579498a2c -> 400 {"error": "nothing to update"} |
| evaluators | PATCH nonexistent -> 404 | PASS | PATCH /v1/evaluators/nope -> 404 {"error": "evaluator not found"} |
| evaluators | other project cannot PATCH e2e evaluator (404) | PASS | 404 |
| evaluators | other project cannot run e2e evaluator (404) | PASS | 404 |
| evaluators | run now (backfill) on trace target | PASS | 200 {"evaluatorId": "42b3bad4-12b2-4200-970a-fda579498a2c", "scored": 0, "skipped": 0, "failed": 2} |
| evaluators | filter name=e2e-eval: jobs only for T1,T2 (not T3) | PASS | jobs=[('t2', 'ERROR', 'judge score is not a number: undefined'), ('t1', 'ERROR', 'judge score is not a number: undefined')] |
| evaluators | EVAL score written to e2e project when judge works (or job errors cleanly) | PASS | scores=0 first=[] |
| evaluators | second run is idempotent (no re-judging COMPLETED) | PASS | 200 {'evaluatorId': '42b3bad4-12b2-4200-970a-fda579498a2c', 'scored': 0, 'skipped': 0, 'failed': 2} |
| evaluators | samplingRate 0 -> all skipped, none scored | PASS | 200 {'evaluatorId': 'f9f077bd-2f03-4c27-9fce-f0a7af0eaddc', 'scored': 0, 'skipped': 2, 'failed': 0} |
| evaluators | create observation-target evaluator (observationType must be lowercase) | PASS | "GENERATION" -> 400 with clear message; lowercase "generation" -> 201, run created job on O1 (manual follow-up) |
| evaluators | filter tags=[ab] matches only T2 | PASS | ids=['t2'] |
| evaluators | hf-classifier w/o URL -> failed job with message | PASS | run={'evaluatorId': 'cee2a20b-4bc6-42bf-bbd2-109f17b14aa4', 'scored': 0, 'skipped': 0, 'failed': 1} jobs=[('ERROR', 'hf-classifier evaluators need GATELANE_CLASSIFIER_URL or a URL  |
| evaluators | failed job retried at most 3 attempts | PASS | last run={'evaluatorId': 'cee2a20b-4bc6-42bf-bbd2-109f17b14aa4', 'scored': 0, 'skipped': 0, 'failed': 0} attempts=[3] |
| evaluators | run nonexistent -> 404 | PASS | 404 |
| evaluators | run with invalid JSON body tolerated | PASS | 200 |
| evaluators | run with invalid since -> 400 | FAIL | 200 {"evaluatorId": "42b3bad4-12b2-4200-970a-fda579498a2c", "scored": 0, "skipped": 0, "failed": 0} |
| evaluators | DELETE evaluator route exists | FAIL | 404 |
| evaluators | jobs status filter (lowercase) | PASS | 200 n=0 |
| langfuse public api | GET /api/public/datasets | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/v2/datasets | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/datasets/e2e228ce4-ds | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/v2/datasets/e2e228ce4-ds | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/dataset-items | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/dataset-run-items | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/score-configs | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/annotation-queues | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| langfuse public api | GET /api/public/datasets/e2e228ce4-ds/runs | N/A | 404 "404 Not Found" — not implemented; not claimed in code/README route table |
| evaluators | filter.tags as string: actual matching behavior | FAIL | tags:"ab" matched T1 (tags a,b) instead of T2 (tag "ab") — iterates characters |
| evaluators | observation-target run with lowercase filter | PASS | job on O1 created; ERROR from judge (mock) |
| gate routes (related) | GET /v1/captures, /replay-runs, /promotions, /audit-log, /canaries without auth | FAIL | all 200 without any Authorization header (bodies not inspected) |
| freeze/frozen datasets | freeze reuse across projects (global content_hash) | SKIP | would need writing to a 2nd project; code-only note |
| datasets | Langfuse SDK getDataset / item.link / dataset runs | SKIP | no /api/public/datasets* or dataset-run routes exist (all 404); not claimed || evaluators | LLM-as-judge run with no judge configured fails with an actionable message | FAIL | jobs ERROR "judge score is not a number: undefined" (worker falls back to MockLLMCaller) |

Note on annotation: the batch-atomicity bug (F3) left trace T3 in the queue, so the TRACE item that `next` handed to alice was T3. Its 3 scores landed correctly on T3 in e2e-check (`source=ANNOTATION`, `configId`, `queueId`, `author=alice`). The observation score has `observationId`. The session score has `sessionId` and appears on `GET /v1/sessions/:id`. None of these scores are visible to the nobodyclimb key.

## FAIL details

### F1. Frozen `datasets` routes need no authentication and accept project keys from any project
- **Severity: high**
- Repro:
  1. With the e2e key, run `POST /v1/eval-datasets/e2e228ce4-ds/freeze`. It returns id `27287775-…`.
  2. Run `curl $GATELANE_URL/v1/datasets?limit=200` with **no Authorization header**. It returns 200 and lists the frozen e2e-check dataset.
  3. Run `curl $GATELANE_URL/v1/datasets/27287775-f91b-4766-8c97-bfa47aa1d0bb` with no auth. It returns 200 with the full `items` array: production inputs and expected outputs copied from traces.
  4. The same reads with the nobodyclimb project key also return 200.
- Expected: these are instance-wide gate routes. README ("project keys get 403 there") and auth.ts say they use `requireToken`: 401 without a token, 403 for project keys.
- Actual: 200 for anonymous callers and for project keys of other projects. Any eval dataset frozen in any project is world-readable.
- Suspected location: `apps/worker/src/canary-api.ts:42` and `apps/worker/src/replay-api.ts:50`. Neither has an auth guard; `canaryApi` and `replayApi` have no `.use(requireToken)`. `canary-api.ts:7` `requireAuth` is applied only to the write routes.

### F2. Other gate read routes are also unauthenticated (found while testing F1; outside the evaluation area)
- **Severity: high**
- Repro: `curl -o /dev/null -w '%{http_code}' $GATELANE_URL/v1/{captures,replay-runs,promotions,audit-log,canaries}` with no auth. Every route returns 200. I checked status codes only and did not inspect response bodies.
- Expected: 401 without a token, 403 for project keys.
- Suspected location: `apps/worker/src/replay-api.ts:26` and the following GET routes; the `canary-api.ts` GET routes. Same cause as F1.

### F3. Adding annotation queue items in a batch is not atomic
- **Severity: medium**
- Repro: `POST /v1/annotation-queues/:id/items` with body `{"items":[{"objectType":"TRACE","objectId":"<valid e2e trace>"},{"objectType":"TRACE","objectId":"nope"}]}`.
- Expected: either everything is added, or nothing is added and the call returns 404. Queue completion already validates all items before writing ("Validate every score before writing any").
- Actual: the call returns 404 `trace "nope" not found`, but the first trace **was inserted**. The client sees a failure, and a retry reports `added` counts that do not match.
- Suspected location: `apps/worker/src/eval-api.ts:368`. Each item is validated and inserted inside the same loop; validation does not happen before the inserts.

### F4. With no judge configured, every LLM-as-judge evaluator fails with a misleading error
- **Severity: medium**
- Repro: create an evaluator (json reply format, NUMERIC) with filter `{"name":"e2e-eval"}`, then `POST /v1/evaluators/:id/run {"since":"2020-01-01T00:00:00Z"}`.
- Actual: the run returns `{"scored":0,"failed":2}`, and both jobs show `ERROR "judge score is not a number: undefined"`. The same happens for observation targets. The worker silently falls back to `MockLLMCaller`, whose reply has no `score` field. An enabled evaluator burns 3 attempts per trace and then gives up for good, and nothing tells the operator that no judge is configured. Evaluators also never use the project's LLM connections, which M2 made project-scoped; only the instance-wide `GATELANE_JUDGE_*` variables are read.
- Expected: either refuse at run or create time with "no judge provider configured (GATELANE_JUDGE_PROVIDER / LLM connection)", or record that message as the job error. Do not use a mock caller in production.
- Suspected location: `apps/worker/src/online-eval.ts:120` (`GATELANE_JUDGE_PROVIDER || "mock"`) and `online-eval.ts:186`.
- Positive check: hf-classifier without a URL fails cleanly with "need GATELANE_CLASSIFIER_URL", and retries stop at 3.

### F5. A score with a `configId` must also repeat `dataType` (no inference from the config)
- **Severity: medium** (affects Langfuse SDK compatibility for scores, which gatelane claims)
- Repro: create a BOOLEAN config, then `POST /api/public/scores {"traceId":T2,"name":"<cfg name>","value":1,"configId":"<bool cfg>"}`.
- Expected: per the Langfuse docs, `dataType` is "automatically set based on the config data type when the configId is provided" (langfuse.com/docs/evaluation/scores/data-model), so the score should be accepted as BOOLEAN.
- Actual: 400 `score config "…-bool" expects BOOLEAN, got NUMERIC`.
- Suspected location: `apps/worker/src/tracing-store.ts:284`. `dataType` is defaulted from the value before the config is loaded at `:317`.

### F6. A score's name is not checked against its config's name
- **Severity: low**
- Repro: `POST /api/public/scores {"traceId":T2,"name":"some-other-name","value":0.5,"configId":"<numeric cfg>"}`. Returns 201.
- Expected: 400, as in Langfuse's `validateConfigAgainstBody` ("Name mismatch based on config"). The Langfuse docs say "Score Name: Must equal the config's name".
- Actual: the score is stored under the wrong name, but linked to the config.
- Suspected location: `apps/worker/src/tracing-store.ts:317-330`.

### F7. Score config creation accepts invalid definitions
- **Severity: low**
- Repro and actual results, each a `POST /v1/score-configs`:
  - `{"dataType":"NUMERIC","minValue":"abc"}` returns 201. `minValue` is silently stored as null, so the config has no lower bound.
  - `{"dataType":"CATEGORICAL","categories":["x"],"minValue":0}` returns 201 with `minValue:0`.
  - `{"dataType":"CATEGORICAL","categories":["x","x"]}` returns 201 with duplicate categories.
- Expected: 400 for each.
- Suspected location: `apps/worker/src/eval-api.ts:291-294`. `Number("abc")` gives NaN, which is not checked with `Number.isFinite`. There is no type-specific validation and no category de-duplication.

### F8. A string `filter.tags` on an evaluator is accepted and matched character by character
- **Severity: low**
- Repro: create an evaluator with `"filter":{"tags":"ab"}` and `samplingRate:0`, then run it with a backfill `since`.
- Expected: 400 `filter.tags must be an array of strings`, or treat the string as `["ab"]`.
- Actual: 201. The run selected trace T1 (tags `["a","b"]`) and **not** T2 (tags `["ab"]`), because each character became a tag condition.
- Suspected location: `apps/worker/src/eval-api.ts:504` (filter shape not validated) and `apps/worker/src/online-eval.ts:266`. Other filter fields (`name`, `userId`, …) are not type-checked either.

### F9. The eval dataset `?status=` filter is case-sensitive
- **Severity: low**
- Repro: archive an item, then `GET /v1/eval-datasets/:name?status=archived`. Returns 0 items; `?status=ARCHIVED` returns 1.
- Expected: case-insensitive, matching the PATCH body (which upper-cases `status`) and the annotation and evaluator job filters.
- Suspected location: `apps/worker/src/eval-api.ts:157` (missing `.toUpperCase()`).

### F10. Reposting a dataset item with an explicit `id` returns 409 instead of upserting; item ids are global across projects
- **Severity: low**
- Repro: `POST /v1/eval-datasets/:name/items {"id":"e2e228ce4-item-fixed","input":"v1"}` returns 201. Repeating it with `"input":"v2"` returns 409 `already exists`.
- Expected: upsert by id, as Langfuse `createDatasetItem` does. At minimum, ids should be scoped per project.
- Actual: 409. `eval_dataset_items.id` is a global primary key, so a project can probe whether an item id exists in another project (409 vs 201).
- Suspected location: `apps/worker/src/eval-api.ts:192` (plain INSERT) and `migrations/0017_project_resources.sql` (`eval_dataset_items.id TEXT PRIMARY KEY`).

### F11. Evaluator run accepts an invalid `since` and silently does nothing
- **Severity: low**
- Repro: `POST /v1/evaluators/:id/run {"since":"not-a-date"}` returns 200 `{"scored":0,"skipped":0,"failed":0}`.
- Expected: 400 `since must be an ISO timestamp`.
- Actual: ISO timestamps are compared as strings against "not-a-date", so no candidates match and the run reports zeros.
- Suspected location: `apps/worker/src/eval-api.ts:554`.

### F12. No delete routes for datasets, dataset items, queue items or evaluators
- **Severity: low**
- Repro: each of these returns 404 "404 Not Found":
  - `DELETE /v1/eval-datasets/:name`
  - `DELETE /v1/eval-datasets/:name/items/:id`
  - `DELETE /v1/annotation-queues/:id/items/:itemId`
  - `DELETE /v1/evaluators/:id`
- Expected: some way to remove test or mistaken data; Langfuse has DELETE for datasets, items and annotation queue items. Today items can only be archived and evaluators only disabled, so the temporary e2e-check data cannot be cleaned up through the API.
- Suspected location: `apps/worker/src/eval-api.ts`. The routes are absent; the header comment lists none.

## Notes (not counted as FAIL)
- **Freeze reuse across projects (code-only, SKIP):** `eval-api.ts:259` looks up `datasets` by `content_hash` across the whole instance. Freezing identical item content in project B returns project A's frozen dataset id with `reused:true`, and the `datasets` row has no project column. Collisions are unlikely, because item ids (UUIDs) are part of the hash, unless explicit item ids are reused.
- **Langfuse public API:** `/api/public/datasets`, `/api/public/v2/datasets`, `/dataset-items`, `/dataset-run-items`, `/score-configs`, `/annotation-queues` and `/datasets/:name/runs` all return 404. Langfuse SDK `getDataset`, `item.link` and dataset runs therefore cannot work. gatelane does not claim these routes (README route table and eval-api.ts list only `/v1/...`), but README line 7 says "Langfuse-compatible … evals", so a user pointing the Langfuse SDK at gatelane will expect them.
- **Observation filter case:** `filter.observationType` is lowercase (`generation`), while Langfuse uses `GENERATION`. The 400 error message lists the valid values, so this is only friction.
- **Evaluator run ignores `enabled`:** `POST /v1/evaluators/:id/run` runs disabled evaluators. This is probably intended as a manual trigger.
