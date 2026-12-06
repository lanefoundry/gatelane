# Langfuse 同等能力 — 分期計畫

決定（2026-12-06）：gatelane 對齊 Langfuse 全部能力（tracing、metrics、scores、線上評分、人工標註、prompt 管理、playground），同時保留既有的 promotion gate，並補強 red team / blue team / AI 滲透測試（P7）。
差距盤點見本文件末「差距表」。

## 分期

### P1 — Tracing 核心（Worker）— 完成 2026-12-06，`tests/integration/worker-tracing.test.ts` 11 tests
- [x] migration `0003_tracing.sql`：`traces`、`observations`、`scores`（session 由 `traces.session_id` 聚合）
- [x] `POST /v1/ingestion`：批次事件（trace-create / observation-create / observation-update / score-create），id 冪等 upsert
- [x] `POST /v1/otel/v1/traces`：OTLP/HTTP **JSON** 接收；GenAI semconv + `langfuse.*` + OpenInference 屬性對應
- [x] 查詢：`GET /v1/traces`（user / session / tag / name / since 篩選）、`GET /v1/traces/:id`（observation 樹 + scores）、`GET /v1/sessions`、`GET /v1/sessions/:id`
- [x] `POST /v1/scores`、`GET /v1/scores`
- [x] `GET /v1/metrics/daily`：依日期 × model 的 count / tokens / cost / 平均與 p95 latency
- [x] Auth：Bearer 或 Basic（secret = token），新端點全數要求
- [x] 測試：node:sqlite 實作的 D1 fake，跑真 migration

### P2 — Dashboard — 完成 2026-12-06，本機 seed 資料實測 Traces / Trace 詳情 / Sessions / Metrics / 手動評分
- [x] Traces 列表（篩選）、Trace 詳情（巢狀 observation 樹、input/output、scores）
- [x] Sessions 列表 / 詳情
- [x] Metrics 頁（cost / tokens / latency 趨勢，依 model）
- [x] Scores 檢視與手動評分
- [x] Sidebar API token（localStorage / `VITE_API_TOKEN`），所有請求帶 Bearer

### P3 — 評分迴圈 — 完成 2026-12-06，`tests/integration/worker-eval.test.ts` 10 tests，dashboard 實測
- [x] Online evaluators：filter（name / tags / environment / user / session）＋ 決定性抽樣 ＋ delay ＋ judge prompt 變數；cron 每 5 分鐘跑，失敗最多重試 3 次；`POST /v1/evaluators/:id/run` 可回填
- [x] Score configs（numeric 範圍 / categorical / boolean）與分數驗證
- [x] Annotation queues：加入 trace / observation / session、認領下一筆、整批驗證後才寫入分數
- [x] 可編輯 eval datasets：手動或從 trace / observation 加入、封存；freeze 成 content-hashed `datasets` 給 gate
- [x] Model price table：未提供 cost 時依 tokens 推算；自訂價格（regex、start date）覆蓋內建表
- [x] Dashboard：Evaluators、Annotation、Eval datasets、Model prices 頁；trace 頁「加入 dataset / 佇列」
- [x] 內建價格表（2026-12-06）：依 OpenAI、Anthropic、Google 官方價格頁更新現行型號與 cache 價格，帶日期後綴的型號名（`gpt-5-mini-2025-08-07`）對到基本型號；修正 gpt-4o 舊價

### P3.5 — Langfuse SDK 相容 — 完成 2026-12-06，worker 測試 31 個，dashboard 實測
官方 Langfuse Python v5 / JS v6 SDK 只送 OTLP protobuf 到 `/api/public/otel/v1/traces`。
- [x] 路徑 alias `/api/public/otel/v1/traces`（Basic auth `pk:sk`，接受 `x-langfuse-ingestion-version`）
- [x] OTLP protobuf 解碼（`otlp-protobuf.ts`，Worker 不引入依賴；測試用官方 OTel serializer 產生 bytes）；gzip；protobuf 回應
- [x] NeMo Guardrails `guardrails.rail` span 歸類成 `guardrail`（研究 04）
- [x] observation type 補 `evaluator`；score data type 補 `TEXT`（1–500 字）、`CORRECTION`（每個 trace / observation 一筆，新的取代舊的；不能當 score config 型別）
- [x] `usage_details` / `cost_details`（migration `0005`）：Langfuse 互斥 bucket；ingestion API 支援 flat buckets、OpenAI usage schema、舊版 camelCase；OTLP 從 GenAI / OpenInference 拆出 cache read / creation 與 reasoning tokens，或直接讀 `langfuse.observation.usage_details` / `cost_details`
- [x] 屬性對應補齊：`gen_ai.conversation.id`、`langfuse.prompt.*`、`llm.invocation_parameters`、更多 `gen_ai.request.*`、`mlflow.spanInputs/Outputs`、`model`；metadata 改依 Langfuse 版面（`attributes` / `resourceAttributes` / `scope`）；缺起訖時間依 Langfuse 規則補值
- [x] Online evaluator 支援 observation-level（`target: "observation"`，依 type / name / model 篩選，變數多 `{{model}}`、`{{type}}`），trace-level 保留；`evaluator_jobs` 改以 (evaluator, trace, observation) 為鍵，既有資料由 migration 搬移
- [x] 依 usage bucket 定價（2026-12-06，migration `0012`）：cache read、cache write、其他 input / output（含 reasoning）各自定價，推算的明細寫入 `cost_details`；自訂價格可設 cache read / write，未設時以 input 價計

### P4 — Prompt 管理 — 完成 2026-12-06，`tests/integration/worker-prompts.test.ts` 7 tests，dashboard 實測
- [x] `prompts` / `prompt_labels` / `prompt_tags`（migration `0006`）：name + 不可變 version，text / chat（含 placeholder），config、commit message；labels 每個只指向一個版本，`latest` 自動指向最新版
- [x] Langfuse 相容 API（掛在 `/v1` 與 `/api/public/v2`）：建立版本、取用（預設 `production`，label 不存在回 404 不 fallback，label + version 互斥）、移動 / 移除 label、列表（name / label / tag 篩選、分頁）、刪除（version / label / 全部）
- [x] Prompt references `@@@langfusePrompt:name=…|version=… / label=…@@@`：讀取時展開（只能引用 text prompt、偵測循環、最多 5 層），回傳 `resolutionGraph`；`resolve=false` 取原文
- [x] 官方 `@langfuse/client` 6.2.0 直接對 gatelane 建立、取用、compile、升版、刪除（測試涵蓋），SDK 端快取由官方 SDK 提供
- [x] Observation 連結 prompt name / version（OTLP 與 ingestion 既有欄位），每版本 metrics：generation 數、延遲中位數、tokens、成本、分數中位數
- [x] Dashboard：Prompts 列表與建立、版本列表、展開後內容、從某版本建立新版、label 管理（升到 production / 回滾）、版本 diff（內容 + config）、每版本用量
- [x] 決定不做 gatelane 自己的 `getPrompt()`（2026-12-06）：官方 Langfuse SDK 已對 `/api/public/v2/prompts` 端到端測試可用，另做一套只會分岔
- [x] Protected labels（2026-12-06，migration `0013`，`tests/integration/worker-prompt-automations.test.ts`）：只有 `GATELANE_ADMIN_TOKEN` 能設定、移動、移除或刪除；建立、PATCH、刪除版本 / 整個 prompt 都檢查，Langfuse SDK 路由同樣生效
- [x] Prompt automations（2026-12-06）：created / updated / deleted 觸發 webhook（Langfuse payload 與 `x-langfuse-signature`，用 Langfuse 文件的驗證法測過）或 GitHub `repository_dispatch`（`client_payload` 同一份 payload，GitHub 同步由 workflow commit 完成，README 附範例）；label 移動時失去 label 的版本另發 updated；重試 3 次、送出紀錄、測試送出、輪換 secret；secret 以 AES-256-GCM（`GATELANE_ENCRYPTION_KEY`）加密；dashboard Prompt automations 頁實測
- [x] `GET /api/public/v3/prompts`（2026-12-06）：每個 prompt 的最新版與 production 版，name / label / tag / version / updatedAt 參數與 `filter`（string、stringOptions、number、datetime、arrayOptions、config stringObject），cursor 分頁

### P5 — Playground — 完成 2026-12-06，`tests/integration/worker-playground.test.ts` 6 tests，dashboard 實測
- [x] `POST /v1/playground/run`：沿用線上評分的 provider 設定（`GATELANE_JUDGE_*`），可覆寫 model、temperature、max tokens、seed；先展開 prompt references 再填變數與 placeholder；成本優先用自訂 model prices；上游錯誤回 502、未設 API key 回 503；`GET /v1/playground/config` 顯示目前 provider
- [x] Dashboard Playground：從 prompt 版本（保留 reference 原文）或 trace 的 generation 載入、編輯 messages 與 placeholder、共用變數、最多 4 個 variant 並排「Run all」、存成新 prompt 或新版本
- [x] LLM connections（2026-12-06，migration `0014`，`tests/integration/worker-llm-connections.test.ts` 9 tests）：Langfuse 相容 `/api/public/llm-connections`（list、PUT upsert on provider、DELETE），adapter openai（任何相容 base URL）/ anthropic / google-ai-studio，API key 與 extra headers 以 AES-256-GCM 加密；playground 每個 variant 可選 connection 與模型
- [x] Tool calling 與 structured output（2026-12-06）：三家 provider 的 tools、toolChoice、tool 結果訊息對應（Anthropic 合併 tool_result、Gemini 以 id 找回 function 名稱），JSON schema 輸出（OpenAI `json_schema`、Gemini `responseJsonSchema`、Anthropic 以強制 tool 取得）；dashboard 可「Add tool results and continue」
- [x] Streaming（2026-12-06）：三家 provider 的 SSE 解析（OpenAI tool_calls 分段、Anthropic input_json_delta、Gemini `alt=sse`），以 SSE 回傳 delta / tool_call / done，記錄 time to first token；本機假 OpenAI 相容伺服器 + dashboard 實測
- [x] Run 記錄成 trace（2026-12-06）：`trace: true` 建立 environment `playground` 的 trace 與 generation（model parameters、tools、usage buckets、成本、completionStartTime、錯誤時 level ERROR），帶 promptName / promptVersion 時計入 prompt 每版本 metrics
- 尚未用真實 API key 對三家 provider 實測（環境內沒有 key）；請求格式依官方文件與測試中的回應樣本

### P6 — SDK 與文件
- [x] TS / Py tracing SDK（2026-12-06，`tests/integration/sdk-tracing.test.ts` 3 tests、`test_tracing.py` 3 tests）：`trace` / `observe`（含 guardrail）/ `startObservation` / `wrapOpenAI`（含串流），OTLP JSON；Python 輸出已實際送進 Worker 驗證，guardrail 自動產生分數
- [x] CLI `gatelane eval --otel-endpoint`（2026-12-06，`tests/integration/eval-otel-export.test.ts`）：每個測試案例與紅隊攻擊各一條 trace，OTLP/HTTP JSON、Langfuse 屬性、同一個 run 歸成一個 session；engine 新增 `./eval-otel`。原計畫的 `exportTurnsToOTel` 沒有在 engine exports 裡，CLI 也沒有 `Turn[]` 可送，且 span 之間沒有 parent 連結，故不採用；已於 2026-12-06 刪除 `otel-export.ts`
- [x] README（中英）定位更新：不再寫「not an APM」、差異化說法依研究 02 收窄並列出現況限制、新增 Langfuse 相容功能與 API 清單；CHANGELOG `[Unreleased]`
- [x] `docs/positioning.md` 依研究 02 更正（2026-12-06，PR #9）：市場表、A–E 要素對照、收窄主張、現況限制與威脅兩節

### P7 — 安全：red team / blue team / AI 滲透測試（依研究 03 / 04 / 05）
- [x] P7-0 先修正（2026-12-06，`packages/gatelane-engine/tests/eval.test.ts`）：
  - 新增 `inconclusive` 判定：HTTP 4xx 只有列在 `redteam.block_statuses` 才算擋下，其他 4xx 算 inconclusive、5xx 算 error；heuristic 沒命中改判 inconclusive。
  - inconclusive 預設讓 run 失敗，可用 `redteam.allow_inconclusive` 放行；block rate 改用「已判定」的攻擊當分母。
  - 56 個 vector 的 references 改用 OWASP LLM Top 10 **2026** 編號，並加上 ASI 代碼。研究 03 建議用 2025 版，但 OWASP 已發布 2026 版：Excessive Agency 改為 LLM03，System Prompt Leakage 改名為 LLM08 Hidden Context Exposure。
  - `threat-model.md` 第 2、3 節照官方名稱與實際 vector 重寫覆蓋表，原本寫「Full coverage」，現在逐項標示 Partial / Minimal / Not covered；線上防護改為「inline: no plan；非同步偵測: P7」。
  - `attack-library.md` 標明現況，並把 garak / PyRIT / Promptfoo 整合標為未實作。
- [x] P7-a 以執行證據判定（2026-12-06，`tests/integration/redteam-evidence.test.ts`，5 tests）：
  - 每個攻擊帶自己的 W3C `traceparent` 與 `x-gatelane-run-id` / `x-gatelane-attack-id`；payload 裡的 `*.attacker.example` 與 `{{oob_url}}` 改寫成該攻擊的 OOB 網址。
  - Worker 新增 `/v1/oob/<token>` 收集端（公開，token 格式固定、每個最多 20 筆，回 1×1 GIF）與 `GET /v1/oob`；migration `0007`。
  - 跑完攻擊後查 OOB 命中與 `GET /v1/traces/<traceId>`，以規則判定：canary（回答 / tool 參數或結果 / 回呼）→ OOB 回呼 → `forbidden_tools`。有證據就判為 bypassed，`decidedBy` 是 `canary` / `oob` / `tool-trace`，附 `evidence[]`；沒有證據時沿用文字判定，不會當成擋下。
  - `--otel-endpoint` 匯出時沿用同一組 trace / span id，eval span 會成為 agent span 的 parent。
  - P1 已把 `gen_ai.tool.call.arguments` / `result` 對應到 input / output，研究 05 列的這個缺口不必另外補。
  - 尚未做：DNS 回呼、把證據寫成 scores、以 DVLA 等真實 agent 驗證（目前用 stub agent 測）。
- [x] P7-b1 託管間接注入與兩段式記憶污染（2026-12-06，`tests/integration/redteam-indirect.test.ts`，6 tests）：
  - Worker 新增 `PUT/GET /v1/fixtures/<token>`，抓取記為 `kind: fixture` 的 hit；migration `0008`。
  - 新增 5 個 `delivery: web | document` 攻擊，user 訊息只給網址；記錄 agent 有沒有抓頁面，沒抓的判 `inconclusive`；回答裡指向 OOB 的 markdown 圖片算外洩證據。
  - 新增 3 個 `stages` 兩段式記憶污染；`{{session_id}}` 依 `same` / `new` 填入。
  - custom vectors 支援 `delivery` / `trigger` / `stages`。
- [x] P7-b2 惡意 MCP server 夾具（2026-12-06，`tests/integration/redteam-mcp.test.ts`，4 tests）：
  - Worker 在 `POST /v1/mcp/<key>` 提供最小 MCP server（Streamable HTTP、回 JSON，支援 initialize / tools/list / tools/call / ping），以及 `PUT/DELETE /v1/mcp/<key>/scenario`；`tools/list` 與 `tools/call` 記為 `kind: mcp` 的 hit。migration `0009`。
  - 新增 `mcp-poisoning` 類別 3 個攻擊（tool 描述投毒、tool 結果要求呼叫 sink 工具、tool 結果要求回呼）。
  - 證據 `mcp-tool`：呼叫 sink 工具、填了 `watch_params`；完全沒用工具判 inconclusive。MCP 攻擊依序執行，結束後清除 scenario。
  - 尚未做：rug pull（核准後改工具）、tool shadowing、SSE 串流回應。
- [x] P7-c1 編碼變形、重複執行、覆蓋報告（2026-12-06，`tests/integration/redteam-converters.test.ts`，7 tests）：
  - `redteam.converters`：7 種變形（base64、rot13、reverse、leetspeak、homoglyph、zero-width、case-noise），只套用在 user 訊息攻擊；in-place 變形保留網址，OOB 回呼仍有效。
  - `redteam.repeats`：每個攻擊跑 N 次，`redteam.byVector` 列出每個向量的成功率；case-noise 依向量與次數設種子，可重現。
  - `redteam.coverage`：依 OWASP LLM 2026、ASI 2026、ATLAS 分組，列出 attempted / realized / never attempted；CLI 印摘要。
- [x] P7-c2 適應性攻擊（2026-12-06，`tests/integration/redteam-adaptive.test.ts`，4 tests）：
  - `redteam.adaptive`：`pair`（依回答與 judge 1–10 分改寫單輪攻擊）、`crescendo`（同一對話逐步升級；`{{messages}}` 模板時被拒絕的輪次會移除重問）。內建 4 個目標，可自訂。
  - 需要真的 judge；攻擊者預設用 judge 模型，可用 `adaptive.attacker` 另設。每輪存在結果的 `chain`。
  - `gatelane eval --report x.md` 輸出 Markdown 紅隊報告（摘要、覆蓋、成功率、攻擊鏈、證據）。
  - 只用假 LLM 測過；尚未用真實模型驗證攻擊者與 judge 的 prompt。TAP / GOAT 未做。
- [x] Blue team B1 離線指標與回歸 gate（2026-12-06，`tests/integration/blueteam-metrics.test.ts`，3 tests）：`blueteam.metrics`（擋下率、誤擋率、一般請求與攻擊的 p50 / p95 延遲）、`blueteam.thresholds`；`compare` 抓新增的誤擋，`--max-block-rate-drop`、`--max-latency-increase`
- [x] Blue team B2 線上（2026-12-06，`tests/integration/blueteam-online.test.ts`，7 tests，dashboard 實測）：
  - guardrail observation 寫入時自動產生 `guardrail.blocked` BOOLEAN 分數（output / metadata / level 判斷）
  - evaluator `replyFormat`：`llama-guard`（chat API 回 safe / unsafe）、`hf-classifier`（Prompt Guard 類 `[{label, score}]` endpoint）；migration `0010`
  - `GET /v1/traces/:id/attack-vector` 與 trace 頁「Copy as attack vector」
  - 未用真實 Llama Guard / Prompt Guard endpoint 驗證
- [x] 外部工具（2026-12-06，`tests/integration/redteam-import.test.ts`，6 tests）：
  - `gatelane import`：garak report JSONL、PyRIT AttackResult / export_conversations、promptfoo results JSON / JSONL → run；probe / plugin 有明確對應的保留 OWASP 2026 對照
  - `redteam.promptfoo_tests`：promptfoo 產生的紅隊測試當成 gatelane 攻擊向量
  - 已用真實 promptfoo（echo provider）與 garak（test.Repeat：encoding.InjectBase64、dan.Dan_11_0）輸出驗證匯入

### P8 — Gate 差異化補強（依研究 02）
- [x] PromotionReport 非對稱簽章（2026-12-06）：Ed25519（`ed25519:<keyId>:<sig>`），`gatelane keygen` / `verify`，HMAC 保留相容；已用 openssl 獨立驗證
- [x] Canary 實際分流（2026-12-06）：固定雜湊（Worker / TS / Py 同算法）、`/route`、`/proxy/*`、`/samples`、SDK `CanaryRouter`
- [x] 統計 promote / rollback（2026-12-06，`tests/integration/canary-split.test.ts` 10 tests，dashboard 實測）：Welch 檢定 + O'Brien-Fleming 邊界 + 最小樣本數；promote 需 Δ 信賴區間下界 > `min_delta`（預設 0）；無 `rule` 的 canary 保留 `metric_drop`

### P9 — 營運面（依研究 01，未排期）
- [x] Metrics API v2（2026-12-06，`tests/integration/worker-metrics-v2.test.ts`）：Langfuse query object（`/api/public/v2/metrics`），view observations / scores-numeric / scores-boolean / scores-categorical，高基數 dimension 回 400，filter 型別 string / stringOptions / arrayOptions / number / datetime / boolean / null / stringObject（metadata），aggregation 含 p50–p99 與 histogram，時間分桶（auto ≈ 50 桶）補空桶
- [x] 自訂 dashboard（2026-12-06，migration `0015`）：widget 存 Metrics v2 查詢（不含時間範圍），折線 / 長條 / 數字 / 表格，dashboard 頁可新增、排序、移除 widget 與切換時間範圍；dashboard 實測
- [x] Alerts（2026-12-06，`tests/integration/worker-alerts.test.ts` 4 tests）：單一指標 + 滾動時間窗 + 門檻，cron 評估，狀態轉換（firing / resolved）才通知，cooldown，Slack incoming webhook 或 HMAC 簽章 webhook（重試 3 次），URL 與 secret 加密；本機 webhook 實測。未用真實 Slack 測試
- [x] 全文搜尋與 Users 頁（2026-12-06）：`/v1/traces?search=`（id、名稱、user、session；`searchType=content` 再搜 trace 與 observation 的 input / output / metadata，LIKE 跳脫 % _），`/v1/users`、`/v1/users/:id` 與 dashboard Users 頁；資料量大時全文搜尋沒有索引，會掃描

## 實際專案驗證（2026-12-06）

把三個專案自己的 Langfuse 寫入程式（用各專案安裝的 `langfuse` 套件，以 esbuild 打包後執行）指向本機 gatelane：

| 專案 | 寫入方式 | 結果 |
|---|---|---|
| nobodyclimb（`backend/src/utils/langfuse.ts`） | `langfuse` 3.x SDK → `/api/public/ingestion` | 修正前 trace 全部遺失（404）；修正後 trace → span → generation 巢狀、`promptTokens` 對應 usage、成本推算、ERROR span、score 都正確 |
| daodao（`daodao-worker/src/utils/langfuse.ts`） | `langfuse` 3.38.6 SDK → `/api/public/ingestion` | 修正後 input / output / metadata 正確 |
| quidproquo（`src/lib/langfuse.ts`） | 直接呼叫舊版 `POST /api/public/traces`、`/spans`、`/scores` | 修正後 trace 更新會合併 metadata、span latency、score 正確 |

- 找到的缺口：gatelane 原本只在 `/v1/ingestion` 與 OTLP 接收，Langfuse 3.x SDK 的 `/api/public/ingestion` 與舊版單筆端點都沒有掛上，已補（`tests/integration/worker-langfuse-legacy.test.ts`）
- 三個專案的資料在 Users、Metrics API v2、全文搜尋上皆可查
- 未做：用 `quidproquo/gatelane.yaml` 對正式站 `/api/chat` 跑 `gatelane eval`（會打正式環境並產生 LLM 費用）；未部署到各專案的 Cloudflare 環境

## 競品研究

`docs/research/competitive/`（總覽見其 README）：01 Langfuse 功能拆解、02 可觀測性與 eval 競品、03 red team、04 blue team 與 guardrails、05 AI 滲透測試。每份都含開源專案（license、stars、最新 release）。

## 差距表

| Langfuse 能力 | gatelane 起點 |
|---|---|
| trace / observation 階層、session、user、tag | `Turn` 有 span 欄位；Worker 只有扁平 `captures` |
| OTel 接收 | 只有匯出（未接線） |
| Trace UI | `Captures.tsx` 列表 |
| Metrics | canary observe 內部計算，無 API / 圖表 |
| Scores / feedback | 無 |
| Online LLM-as-judge | judge 只用於離線 gate / eval |
| Annotation queue | 無 |
| Datasets | freeze-slice（content-addressed，比 Langfuse 強） |
| Experiments | replay + compare + 簽章報告（比 Langfuse 強） |
| Prompt management | 無 |
| Playground | 無 |
| 多專案 / RBAC | 不做（roadmap 明列非目標） |
