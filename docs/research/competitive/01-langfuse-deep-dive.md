# Langfuse 完整功能拆解（gatelane 規格參考）

- 研究日期：2026-12-06
- 範圍：Langfuse 最新版（server v4.94.0、Python SDK v5.3.0、JS SDK v6.2.0）的資料模型、ingestion、SDK、tracing UI、metrics、cost、scores、LLM-as-a-judge、annotation queues、datasets / experiments、prompt management、playground、public API、RBAC、self-host 架構、OSS 與 EE 的分界、定價，以及 2026 年的重要變化。
- 用途：gatelane 決定對齊 Langfuse 全部能力，本文件當作規格參考。第 5 節功能矩陣列出每一項在 Langfuse OSS、Langfuse Cloud/EE、gatelane 現況（依 2026-12-06 `feature/langfuse-tracing-core` 分支的實際程式碼判斷）與 gatelane 計畫期別（對應 `docs/plans/langfuse-parity.md`）。
- 來源原則：
  - 以 langfuse.com/docs、langfuse.com/changelog、官方 OpenAPI spec（`https://cloud.langfuse.com/generated/api/openapi.yml`）、`langfuse/langfuse` 與 `langfuse/langfuse-docs` 兩個 GitHub repo 為主。
  - GitHub 數字一律由 `gh api` 取得。
  - 查不到的標「未查證」，行銷說法標「行銷宣稱」。
- 抓取限制：
  - 研究當天 Groundlane `web_fetch` 抓 langfuse.com 部分頁面回 502。
  - 這些頁面改讀官方頁面的 `.md` 版本，或讀 `langfuse/langfuse-docs` main branch 的原始檔（langfuse.com 就是由這個 repo build 出來的）。
  - 文中 URL 一律寫成對應的 langfuse.com 網址。
  - 定價頁 live 版本沒有成功抓到，定價數字取自 docs repo 的 `components/home/pricing/PricingTable.tsx`，可能與線上頁面有短暫落差。

## 1. TL;DR

1. **Langfuse v4 的資料模型已經不是 gatelane P1 對齊的那一套。**
   - v4 改成單一張 immutable、append-only 的 observations 表，trace 只是 root span。
   - Cloud 從 2026-11-16 起只跑 v4，legacy `POST /api/public/ingestion` 只剩 `score-create` 可用，trace 讀取 API（`GET /traces`、`/sessions`、`/metrics/daily`）也一併移除。
   - 新的讀取 API 是 Observations v2、Metrics v2、Scores v3。來源：[changelog v4](https://langfuse.com/changelog/2026-08-17-langfuse-v4)、[deprecated API migration](https://langfuse.com/faq/all/deprecated-api-migration)。
   - gatelane 的 `/v1/ingestion` 與 upsert 語意對應的是 v3，要對齊「最新的 Langfuse」就要以 OTLP 為主。
2. **OTLP 是唯一的 trace 寫入路徑，gatelane 目前接不到官方 SDK。**
   - Langfuse 收 OTLP/HTTP 的 protobuf 與 JSON（不收 gRPC），走 Basic auth（`pk:sk`），需帶 `x-langfuse-ingestion-version: 4` header 才是即時寫入。
   - 官方 Python v5 / JS v6 SDK 只走這條路，送的是 protobuf。
   - gatelane 有兩個落差：路徑是 `/v1/otel/v1/traces` 而不是 `/api/public/otel/v1/traces`，而且收到 protobuf 會回 415。
   - 結論：**現在拿官方 Langfuse SDK 指向 gatelane 是接不起來的**。補上路徑 alias 與 protobuf 解碼，是投入最少、相容性收益最大的一步。
3. **gatelane P1 的 observation type 少了 `evaluator`。** Langfuse 官方列了 10 種 observation type，score data type 也從 3 種擴成 5 種，多了 `TEXT` 與 `CORRECTION`。gatelane P1 有 9 種 observation type，score 只有 NUMERIC / CATEGORICAL / BOOLEAN。來源：[observation types](https://langfuse.com/docs/observability/features/observation-types)、[scores data model](https://langfuse.com/docs/evaluation/scores/data-model)。
4. **Evaluation 在 2026 年大改，v4 之後 trace-level evaluator 已停止執行。** 新增或改版的部分：
   - observation-level LLM-as-a-judge（2026-02-13）
   - 可重用的 evaluators 與 rules，並有版本（API 與 MCP 都能管理）
   - code evaluators（2026-05-28）
   - decision-model evaluators
   - experiments 重做成一級概念（2026-04-13），提供 `/experiments` API

   gatelane P3 的 online evaluator 應該直接做 observation-level，不要做 trace-level。
5. **Langfuse 已經在往「agent 營運平台」走。** 2026 年推出 AI Gateway（Rust、MIT、2026-11-04 public beta，帶 budgets 與 guardrails）、Halo 站內 agent、Monitors / Alerts（Slack / PagerDuty / webhook）、Topics 分群、Skill management。
   - 其中 guardrails（PII、secrets、prompt injection）與 gatelane 的安全定位有交集，但它是 runtime 攔截。
   - Langfuse 沒有 pre-production red team 或 promotion gate，這仍是 gatelane 的差異化空間。
6. **OSS 給得很多，商業版只鎖企業治理。**
   - MIT 的 OSS 版包含所有 eval、prompt、dataset、playground、alerts、AI Gateway、Enterprise SSO 與 org-level RBAC。
   - EE license 只鎖 project-level RBAC、protected prompt labels、data retention、server-side masking、audit logs、SCIM / Org API、UI customization 這類治理功能。來源：[license-key](https://langfuse.com/self-hosting/license-key)。
   - gatelane 要用功能換到使用者，空間不大，應該靠差異化取勝。
7. **ClickHouse 已在 2026-01-16 收購 Langfuse。** 收購與 ClickHouse 的 $400M Series D 同日宣布，交易條款未揭露。LICENSE 版權方已改成 ClickHouse, Inc.，self-host Enterprise 改成與 ClickHouse Cloud / BYOC / Private 綁售。
   - v4 最低需求是 ClickHouse 25.12，self-host 的資料層與 ClickHouse 綁得更深。
   - 這裡有一個推論：gatelane 跑在 Cloudflare Workers + D1 上、零 ClickHouse 依賴，部署門檻明顯較低，可以當定位點。
   - 來源：[Langfuse blog](https://langfuse.com/blog/joining-clickhouse)、[ClickHouse 新聞稿](https://clickhouse.com/blog/clickhouse-raises-400-million-series-d-acquires-langfuse-launches-postgres)。

## 2. 總覽表

| 名稱 | 類型 | License | Stars（gh，2026-12-06） | 最新 release（gh） | 定價摘要 | 核心能力 |
|---|---|---|---|---|---|---|
| Langfuse server（[langfuse/langfuse](https://github.com/langfuse/langfuse)） | 兩者（OSS + Cloud / EE） | MIT，但 `ee/`、`web/src/ee/`、`worker/src/ee/`、`packages/shared/src/server/ee/` 走 `ee/LICENSE`（GitHub 判定為 NOASSERTION） | 38,253 | v4.94.0（2026-12-04） | OSS 免費；Cloud 方案 Hobby 免費、Core $29、Pro $199、Enterprise $2,499 / 月；self-host Enterprise 客製報價，與 ClickHouse 方案綁售 | Tracing（OTel）、metrics、cost、scores、LLM-as-a-judge、annotation queues、datasets / experiments、prompt management、playground、AI Gateway、alerts |
| langfuse-python（[repo](https://github.com/langfuse/langfuse-python)） | OSS | MIT | 526 | v5.3.0（2026-12-02） | 免費 | 以 OTel 為基礎的 Python SDK（`@observe`、`start_as_current_observation`、experiment runner、prompt 快取） |
| langfuse-js（[repo](https://github.com/langfuse/langfuse-js)） | OSS | MIT | 182 | v6.2.0（2026-12-02） | 免費 | 以 OTel 為基礎的 TS / JS SDK（`@langfuse/tracing`、`@langfuse/otel`、`@langfuse/client` 等套件） |
| Langfuse AI Gateway（monorepo 中的 `ai-gateway/`） | OSS（beta） | MIT（`Cargo.toml`） | 同 server repo | 隨 server 發布 | 每個 gateway generation 算 1 billable unit | OpenAI / Anthropic 相容 proxy、budgets、guardrails、model policies |

## 3. 架構一頁看懂

- **Ingestion 流程**：SDK / OTel exporter 送到 `POST /api/public/otel/v1/traces`，接著依序經過：
  1. Web 收到後**先寫進 S3 / Blob**。
  2. Redis queue 只放 reference。
  3. Worker 從 S3 讀出來，寫進 ClickHouse。

  寫 ClickHouse 時，v4 的兩張表是 `events_full` 與 `events_core`，後者是由 materialized view 產生的輕量投影。來源：[self-hosting](https://langfuse.com/self-hosting)、[v3→v4 upgrade](https://langfuse.com/self-hosting/upgrade/upgrade-guides/upgrade-v3-to-v4)。
- **儲存分工**：
  - Postgres：交易型資料，例如 prompts、datasets、configs、users。
  - ClickHouse：observations 與 scores。
  - Redis / Valkey：queue 與 cache。
  - S3：原始事件、多模態檔案、大型 exports。
- **讀取路徑**：UI 與 public API 都打 ClickHouse，經 Observations v2、Metrics v2、Scores v3 讀取。其他 endpoint 可能延遲約 10 分鐘；文件各頁寫的 10 分鐘與 15 分鐘不一致。來源：[OpenAPI spec](https://cloud.langfuse.com/generated/api/openapi.yml)。
- **非同步工作**：worker 負責 evaluator 執行、exports、data retention、batch actions。

## 4. 逐項筆記（Langfuse）

### 4.1 資料模型

> 版本基準（2026-12-06 查）：server v4.94.0（[release](https://github.com/langfuse/langfuse/releases/tag/v4.94.0)）、langfuse-python v5.3.0（[release](https://github.com/langfuse/langfuse-python/releases/tag/v5.3.0)）、langfuse-js v6.2.0（[release](https://github.com/langfuse/langfuse-js/releases/tag/v6.2.0)）。標記：「未查證」＝來源中找不到；「行銷宣稱」＝無方法或數據佐證的宣傳說法；「⚠ 文件矛盾」＝官方來源彼此不一致。

#### 核心概念

- **Observation**：應用的單一步驟（LLM call、tool call、retrieval…），可巢狀；Langfuse 把 span 稱為 observation，`span` 也是其中一種 type（[data-model](https://langfuse.com/docs/observability/data-model)）。
- **Trace**：一次 request/operation，邏輯上就是「共用同一 `trace_id` 的 observation 集合」（[data-model](https://langfuse.com/docs/observability/data-model)）。v4 **沒有另外 ingest 的 trace entity**，也沒有獨立的 trace input/output，整體 request/response 放在 root observation（[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)）。
- **Session**（選用）：同一段使用者互動的多個 trace，Session 1:n Trace；跨服務合成單一 trace 應用 distributed tracing，不是 session（[sessions](https://langfuse.com/docs/observability/features/sessions)）。
- 概念上只有**一張 observations table**：每列是 observation 資料加一份 trace-level attributes（`user_id`、`session_id`、`tags`、`metadata`）副本，由 SDK propagate；SDK 本機 batch、background exporter 非同步送出；short-lived 程式**必須** `flush()`，否則 buffer 內資料遺失（[data-model](https://langfuse.com/docs/observability/data-model)）。

#### v4 變更：observations-centric immutable model（重點）

| 項目 | v3 | v4 | 來源 |
|---|---|---|---|
| 儲存 | traces 與 observations 分表，ClickHouse read-time join + dedup updates | 一張 denormalized observations table，不 join | [v4 changelog](https://langfuse.com/changelog/2026-08-17-langfuse-v4) |
| 寫入語意 | create + update events | 每個完成的 observation **只寫一次**，immutable、append-only | 同上 |
| Trace attributes | 存 trace 表 | Python SDK ≥ 4.7.0 / JS ≥ 5.4.0 在 ingest 前寫進每個 observation | 同上 |
| Trace input/output | 一級欄位 | **deprecated**，改 root span 的 `langfuse.observation.input/output`；`langfuse.trace.input/output` 只為 trace-level LLM-as-a-judge 相容而保留 | [migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4) |
| 讀取 API | 舊 public API（trace、sessions、metrics v1 等） | Observations API v2（cursor）＋ Metrics API v2 | [v4 changelog](https://langfuse.com/changelog/2026-08-17-langfuse-v4) |
| Tags | — | 因 immutable model，建立後**不能在 UI 新增或修改** | [tags](https://langfuse.com/docs/observability/features/tags) |

- 後果：只放在 root span 的 attribute，filter/aggregate 子 observation 時**拿不到**；必須複製到每個 span：`langfuse.user.id`/`user.id`、`langfuse.session.id`/`session.id`/`gen_ai.conversation.id`、`langfuse.trace.name`、`langfuse.trace.tags`、`langfuse.trace.metadata.<key>`、`langfuse.version`、`langfuse.release`、`langfuse.environment`（[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)）。
- **不能用重送同一 ID 來更新**：v4 read path 不保證 dedup，同 `id` 無一致性保證（連 eventual consistency 都沒有）；start time 不同 → 兩筆 duplicate（膨脹 `sum(totalCost)`）；start time 相同 → 靜默只留一個版本（[tracing-data-updates](https://langfuse.com/faq/all/tracing-data-updates#traces-and-observations)）。flush 前在記憶體更新 span 屬正常用法（[tracing-data-updates](https://langfuse.com/faq/all/tracing-data-updates)）。
  - ⚠ 文件矛盾：migration 頁寫 start time 相同時「默默保留較早、不完整的版本」（[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)）；FAQ 寫保留「最後處理」的版本（可能是較早不完整的）（[tracing-data-updates](https://langfuse.com/faq/all/tracing-data-updates#traces-and-observations)）。
- 不要以相同 ID 同時從 legacy REST 與 OTel 送進同一 project（duplicate）（[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)）。事後補資料用 scores 或 UI（bookmark/publish）；Score 覆寫需 `id` + `name` + `toDate(timestamp)` 相同（[tracing-data-updates](https://langfuse.com/faq/all/tracing-data-updates#updating-scores)）。
- 時程：2026-08-17 v4 上 Cloud、self-hosted GA；**2026-11-16 Cloud 改 v4-only**，legacy APIs、features、ingestion 當天移除；self-hosted 無強制切換日，v3 security patch 到 2027-01（[v4 changelog](https://langfuse.com/changelog/2026-08-17-langfuse-v4)）。實際移除 endpoint 的逐條清單 changelog 未列 → 未查證；目前 openapi.yml 已無 `/api/public/ingestion`，`/api/public/traces` 只剩 DELETE，也無 `/api/public/sessions`（[openapi](https://langfuse.com/openapi.yml)，對檔案的觀察）。
- 行銷宣稱：「Initial table loads … from seconds to milliseconds」「dashboards … at least 10x faster」（無 benchmark 方法）；materialized views 屬未來規劃（[v4 changelog](https://langfuse.com/changelog/2026-08-17-langfuse-v4)）。

#### Observation 欄位（`ObservationV2`，`GET /api/public/v2/observations`）

`fields` 參數選 field group，不指定時回 `core` + `basic`（[openapi](https://langfuse.com/openapi.yml)）。

| 欄位 | 型別 | Group | 說明 |
|---|---|---|---|
| `id` | string | core | observation ID |
| `traceId` | string? | core | 所屬 trace |
| `startTime` / `endTime` | date-time / date-time? | core | |
| `projectId` | string | core | |
| `parentObservationId` | string? | core | **physical** parent；被 SDK 標成 app root 者仍可能非 null |
| `type` | string | core | 大寫值（GENERATION/SPAN/…）；schema 中無獨立 enum |
| `isRootObservation` | boolean? | basic | logical root：無 physical parent 或被 SDK 標為 app root |
| `name`, `level`, `statusMessage`, `version`, `environment` | | basic | `level` ∈ DEBUG/DEFAULT/WARNING/ERROR |
| `bookmarked`, `public` | boolean? | basic | |
| `userId`, `sessionId` | string? | basic | denormalized trace context |
| `completionStartTime`, `createdAt`, `updatedAt` | date-time? | time | |
| `input` / `output` | any? | io | v2 一律 raw string（`parseIoAsJson=true` → 400） |
| `metadata` | object? | metadata | 每值預設截 200 字元，`expandMetadata=k1,k2` 取完整值 |
| `model`, `internalModelId`, `modelParameters` | | model | `model` 為使用者提供；`internalModelId` 為比對到的定義 |
| `usageDetails` | map<string,int>? | usage | |
| `costDetails` | map<string,double>? | usage | USD |
| `totalCost` | double? | usage | USD |
| `usagePricingTierName` | string? | usage | 套用的 pricing tier |
| `promptId` / `promptName` / `promptVersion` | string/string/int | prompt | |
| `latency`, `timeToFirstToken` | double? | metrics | **秒** |
| `modelId`, `inputPrice`, `outputPrice`, `totalPrice` | string? | （schema 列 required） | decimal string（如 `"0.0001"`）；未要求 `model` group 時為 null |
| `traceName`, `tags`, `release` | | trace_context | parent trace 資訊（denormalized） |

所有欄位來源：[openapi](https://langfuse.com/openapi.yml)。舊 `Usage` schema（`input/output/total/unit/inputCost/outputCost/totalCost`）標 Deprecated（[openapi](https://langfuse.com/openapi.yml)）。目前 openapi 無 `Trace` 讀取 schema；舊 GET trace 欄位清單未查證。

API 層行為（[openapi](https://langfuse.com/openapi.yml)）：
- cursor pagination，`limit` 預設 50、最大 1000；頁面可少於 limit（甚至 0）仍帶 `meta.cursor`，需拉到 cursor 消失；無 start-time 下界時只搜 2020-01-01 起。`filter` type：`datetime string number stringOptions arrayOptions stringObject numberObject boolean null`；`numberObject` 僅用於 metadata（`= > < >= <=`），value 必須是 JSON number。衍生可濾欄位：`tokensPerSecond inputTokens outputTokens totalTokens inputCost outputCost totalCost traceTags`（`tags` alias）。
- `matches` 運算子只用於 `input`、`output`、stringObject `metadata`，走 events table text index；input/output 不分大小寫，metadata 分大小寫；`%`、`_` 為字面字元。

#### Observation types（10 種）

| Type | 用途 | Type | 用途 |
|---|---|---|---|
| `event` | 離散事件 | `span` | 一段工作單元的持續時間（通用） |
| `generation` | AI 模型 generation；**擷取 usage/cost**；唯一產生 Messages 的 type | `embedding` | 產生 embeddings；**擷取 usage/cost** |
| `agent` | 決定應用流程（LLM 引導使用 tools） | `tool` | 單一動作（function/API call）；結果掛到對應 tool call |
| `chain` | 串接步驟（retriever context → LLM） | `retriever` | 唯讀資料擷取（vector store、DB） |
| `evaluator` | 評估 LLM 輸出 | `guardrail` | 防惡意內容 / jailbreak |

來源：[observation-types](https://langfuse.com/docs/observability/features/observation-types)、[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)、[messages](https://langfuse.com/docs/observability/features/messages)。Python `as_type`（≥3.3.1）、TS `asType`（≥4.0.0）；API filter 用大寫（[openapi](https://langfuse.com/openapi.yml)）。

#### 屬性約束速查

| 屬性 | 規則 | 來源 |
|---|---|---|
| `sessionId` | US-ASCII、< 200 字元，超過被 **drop** | [sessions](https://langfuse.com/docs/observability/features/sessions) |
| `userId` | 任意唯一識別字；長度/字元限制未查證（Python v4 驗證規則寫上限 200） | [users](https://langfuse.com/docs/observability/features/users)、[py-v3-to-v4](https://langfuse.com/docs/observability/sdk/upgrade-path/python-v3-to-v4) |
| `environment` | regex `^(?!langfuse)[a-z0-9-_]+$`、≤ 40 字元；預設 `default`；首次 ingest 建立，UI 不能刪/改名；存在 traces/observations/scores/sessions | [environments](https://langfuse.com/docs/observability/features/environments) |
| `tags` | 每個 ≤ 200 字元（超過 drop）；trace 上為所有 observation tags 聯集；不可事後修改；高 cardinality 識別字應放 metadata | [tags](https://langfuse.com/docs/observability/features/tags) |
| `release` | 整個應用（semver / git sha）；解析序：SDK init → `LANGFUSE_RELEASE` → 平台自動值（Vercel/Heroku/Netlify） | [releases](https://langfuse.com/docs/observability/features/releases-and-versioning) |
| `version` | 個別 observation 元件版本，所有 type 皆可 | 同上 |
| `level` | DEBUG/DEFAULT/WARNING/ERROR + `statusMessage`；OTel 頁寫預設 `DEFAULT`，log-levels 頁未明文規定 server 預設 | [otel](https://langfuse.com/integrations/native/opentelemetry)、[log-levels](https://langfuse.com/docs/observability/features/log-levels) |
| Trace / observation ID | W3C：trace 32 小寫 hex、observation 16 小寫 hex；observation ID 不可自訂；trace ID 可 seed 產生（`create_trace_id(seed=)` / `createTraceId(seed)`），seed 雜湊演算法未查證 | [instrumentation](https://langfuse.com/docs/observability/sdk/instrumentation)、[trace-ids](https://langfuse.com/docs/observability/features/trace-ids-and-distributed-tracing) |

#### Metadata

- 存成 string；數值比較只對能 parse 成數字的值有效；boolean 以文字比對。巢狀物件：Python SDK v5 / JS v6 + server ≥ v4.59.0 轉成可過濾 dotted path（`a.b`），衝突時**先出現者勝**（同上）。
- Propagated metadata：值序列化 JSON 後 ≤ 200 字元（string ≤ 198），超過或 top-level null 帶 warning drop；Python v4 / JS v5 只允許 ≤ 200 字元 string（同上）。Python v5 span 上 metadata 為 JSON-encoded（如 `'"prod"'`）（[masking](https://langfuse.com/docs/observability/features/masking)）。
- Numeric metadata filter（2026-11-26，v4 only）：observations table、v2 widgets、alerts、v2 API、MCP，如 `metadata.latency_ms:>200`（[changelog](https://langfuse.com/changelog/2026-11-26-numeric-metadata-filters)）。可 filter 不等於可在 dashboard group（[metadata](https://langfuse.com/docs/observability/features/metadata)）。整體大小上限未查證。

#### usage_details / cost_details 形狀

```json
{ "usageDetails": { "input": 86, "input_cached_tokens": 17817, "output": <int>, "output_reasoning_tokens": <int>, "total": <sum> },
  "costDetails":  { "input": <usd>, "input_cached_tokens": <usd>, "output": <usd>, "total": <usd> } }
```

- 型別：`usageDetails: {[type]: integer}`、`costDetails: {[type]: double USD}`（[openapi](https://langfuse.com/openapi.yml)）。`input`/`input_cached_tokens` 數值取自 [token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking) 的 OpenAI 例（prompt 17,903 其中 cached 17,817），其餘為佔位。
- **Bucket 互斥**：`input` 不含 `input_*`、`output` 不含 `output_*`；`total` 是加總不是 bucket，未填時自動加總；重疊會讓 usage 與 inferred cost **重複計算**（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）。
- Usage 必須 ingest；cost 可 ingest 或 inferred，**兩者都有時 ingested 優先**；model definition 價格 key 必須與 usage key 完全一致（同上）。正規化規則見 4.6。

#### Multi-modality / Media

- Reference 格式：`@@@langfuseMedia:type={MIME}|id={MEDIA_ID}|source={base64_data_uri|bytes|file}@@@`，可放在 trace/observation 的 `input`、`output`、`metadata`；SDK 自動抽出 base64 data URI 上傳（[multi-modality](https://langfuse.com/docs/observability/features/multi-modality)）。
- API 流程：`POST /api/public/media`（required：`contentType`、`contentLength`、`sha256Hash`、`field`；context 二選一：`traceId`(+`observationId`) 或 `datasetId`+`datasetItemId`）→ 回 `mediaId` 與 `uploadUrl`（已存在則 null＝dedup）→ `PUT` presigned URL（驗 length/type/SHA256）→ payload 放 reference token；唯一性 = project + content type + SHA256；單檔上限 `LANGFUSE_S3_MEDIA_MAX_CONTENT_LENGTH` 預設 1 GB；未在 client 處理的大型 base64 server 會 fallback 處理；Cloud attachments 目前免費（保留未來計價）（[multi-modality](https://langfuse.com/docs/observability/features/multi-modality)）。

#### Messages（trace 對話視圖的衍生規則）

- 只由 `generation` 產生：每個 generation 的 input 只加入未出現過的 messages + output；相同 system prompt 只顯示一次。Normalized message：`role` ∈ system/user/assistant/tool；`parts` ∈ `text reasoning tool-call tool-result file data custom`；依 payload 形狀偵測格式（OpenAI、Anthropic、Google、LangChain、Vercel AI SDK、OTel GenAI、Pydantic AI、Semantic Kernel…）（同上）。
- 不共用 history 的 generation（guardrail、sub-agent、平行呼叫）或 input 丟掉先前 messages 時開新 thread（編號 1.1、1.2…）；generation+tool observations > 1,000 或 messages 總長 > 1M 字元時不產生。OTel 來源優先序：`langfuse.observation.input/output` > `gen_ai.input/output.messages` > `gen_ai.prompt.*`/`gen_ai.completion.*` > `llm.input/output_messages.*` > `ai.prompt.messages`（Vercel AI SDK）（同上）。

### 4.2 Ingestion（OTel / legacy API）

#### 總覽

- v4 唯一受支援的 trace 寫入路徑是 OTLP；legacy Ingestion API deprecated，Cloud 於 **2026-11-16 sunset**，self-hosted v4 在預設 `events_only` write mode 下不可用（[public-api](https://langfuse.com/docs/api-and-data-platform/features/public-api#ingest-traces)）。
- 唯一 real-time 路徑：`POST /api/public/otel/v1/traces` 寫 + `GET /api/public/v2/observations` / `GET /api/public/v2/metrics` 讀；其他 public API 可能延遲約 10 分鐘（[openapi](https://langfuse.com/openapi.yml)，`info.version: '4'`）。
- 只收 **traces**：送到 `/api/public/otel/v1/metrics` 會被接受但**丟棄**；logs 無 endpoint；**span links 被忽略**；官方建議 logs/metrics 改送 ClickStack（[faq](https://langfuse.com/faq/all/opentelemetry-logs-metrics-span-links)）。

#### OTLP endpoint 規格

| 項目 | 值 | 來源 |
|---|---|---|
| Base / traces endpoint | `{host}/api/public/otel` / `{host}/api/public/otel/v1/traces` | [otel](https://langfuse.com/integrations/native/opentelemetry#opentelemetry-endpoint) |
| Hosts | EU `cloud.langfuse.com`（預設）、US `us.cloud`、JP `jp.cloud`、HIPAA `hipaa.cloud`；self-hosted ≥ v3.22.0 | 同上、[compatibility](https://langfuse.com/docs/compatibility) |
| Protocol | OTLP/HTTP，`application/x-protobuf` 或 `application/json`；**不支援 gRPC**；支援 `Content-Encoding: gzip` | [otel](https://langfuse.com/integrations/native/opentelemetry#troubleshooting)、[openapi](https://langfuse.com/openapi.yml) |
| Auth | Basic：`base64("pk-lf-…:sk-lf-…")`（GNU `base64 -w 0`） | 同上 |
| Header | `x-langfuse-ingestion-version: 4` | [otel](https://langfuse.com/integrations/native/opentelemetry#real-time-ingestion) |
| Env 範例 | `OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic ${AUTH},x-langfuse-ingestion-version=4"`（signal-specific 用 `OTEL_EXPORTER_OTLP_TRACES_HEADERS`） | 同上 |
| 成功回應 | `200 {}`（`OtelTraceResponse`）；spec 錯誤碼 400/401/403/404/405；`partialSuccess` 是否實作未查證 | [openapi](https://langfuse.com/openapi.yml) |

Request body（`opentelemetry_exportTraces`，即 `ExportTraceServiceRequest`）（[openapi](https://langfuse.com/openapi.yml)）：
`resourceSpans[] → {resource.attributes[], scopeSpans[] → {scope{name,version,attributes}, spans[]}}`；`OtelSpan` = `traceId`(16 bytes)、`spanId`(8 bytes)、`parentSpanId`、`name`、`kind`(1=INTERNAL…5=CONSUMER)、`startTimeUnixNano`、`endTimeUnixNano`、`attributes`、`status`；attribute value ∈ `stringValue/intValue/doubleValue/boolValue`。

原始碼觀察的伺服器行為（以 commit 固定）：
- Content-Type 以 `includes()` 寬鬆比對，其他 → `400 {"error":"Invalid content type"}`；解析失敗 → 400 `Failed to parse OTel Protobuf/JSON Trace`；結構驗證失敗 → 400 且「The entire export was rejected and no spans were ingested」（**整包拒絕**）（[processOtelIngestion.ts](https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts#L55-L101)、[L212-L221](https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts#L212-L221)）。
- ingestion-version header 值 > 4 或非數字 → 400 `Unsupported x-langfuse-ingestion-version … Maximum supported: "4"`；< 4 合法但走 dual write（[L257-L269](https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts#L257-L269)）；header 名接受 hyphen 與 underscore（[traces/index.ts](https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/pages/api/public/otel/v1/traces/index.ts#L100-L108)）。
- route 宣告 `traces:create`、rate-limit resource `ingestion`；用量超門檻 → Forbidden「Ingestion suspended: Usage threshold exceeded」（[traces/index.ts](https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/pages/api/public/otel/v1/traces/index.ts#L29-L43)）。
- body 過大 → **413**（[otelRequestBody.ts](https://github.com/langfuse/langfuse/blob/ea3c905cd535fb7d54c008ed8ea89d6f3ba684b9/web/src/server/otel/otelRequestBody.ts#L28-L57)）；self-host 上限 `LANGFUSE_OTEL_INGESTION_MAX_BODY_BYTES` 預設 512 MiB，gzip 解壓後也檢查（[env.mjs](https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/env.mjs#L740-L744)）；16 MiB 以上只 log warn。

#### Real-time 與 `x-langfuse-ingestion-version: 4`

- 加 header → 即時出現在 v4 data model 與 v2 APIs；Python ≥ 4.7.0、JS ≥ 5.4.0 已自動送（[otel](https://langfuse.com/integrations/native/opentelemetry#real-time-ingestion)、[compatibility](https://langfuse.com/docs/compatibility#faq-delay)）。
- **只加 header 不會讓 span 格式變 v4-ready**，仍需完成 migration（[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)）。
- ⚠ 文件矛盾（延遲上限）：OTel 頁寫不加 header「最多延遲 10 分鐘」（[otel](https://langfuse.com/integrations/native/opentelemetry#real-time-ingestion)）；public-api、metrics-api、compatibility FAQ 寫「最多 15 分鐘」（[public-api](https://langfuse.com/docs/api-and-data-platform/features/public-api#v2)、[metrics-api](https://langfuse.com/docs/metrics/features/metrics-api)、[compatibility](https://langfuse.com/docs/compatibility#faq-delay)）；compatibility 同頁另一段又寫 10 分鐘。

#### OTel attribute mapping

通則：`langfuse.*` **永遠優先**於通用 conventions；官方說「aims to be compliant with OTel GenAI semconv」屬目標陳述非保證；含 `__proto__`/`constructor`/`prototype` 的 key 被靜默丟棄；attribute 只支援 scalar 與 scalar array，結構化值（input/output/modelParameters/usage/cost/metadata）須序列化成 JSON string（[otel](https://langfuse.com/integrations/native/opentelemetry#property-mapping)、[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)）。

Trace-level（可設於任一 span，依優先序）（[otel](https://langfuse.com/integrations/native/opentelemetry#trace-level-attributes)）：

| 欄位 | `langfuse.*` | 其他 conventions |
|---|---|---|
| `name` | `langfuse.trace.name` | root span name |
| `userId` | `langfuse.user.id` | `user.id` |
| `sessionId` | `langfuse.session.id` | `session.id`、`gen_ai.conversation.id`（多個時第一個勝出） |
| `release` | `langfuse.release` | — |
| `public` | `langfuse.trace.public`（bool） | — |
| `tags` | `langfuse.trace.tags`（string[]） | — |
| `metadata` | `langfuse.trace.metadata.*` | root span observation metadata |
| `input`/`output`（v4 deprecated） | `langfuse.trace.input`/`.output` | root span observation input/output |
| `version`/`environment` | root span 上對應屬性 | — |

Observation-level（依優先序）（[otel](https://langfuse.com/integrations/native/opentelemetry#observation-level-attributes)）：

| 欄位 | `langfuse.*` | `gen_ai.*`（OTel GenAI） | OpenInference | MLflow / 其他 |
|---|---|---|---|---|
| `type` | `langfuse.observation.type` | `gen_ai.operation.name`（推論用） | — | model fallback → `span` |
| `level` | `langfuse.observation.level` | — | — | 由 `span.status.code` 推論 |
| `statusMessage` | `langfuse.observation.status_message` | — | — | `span.status.message` |
| `metadata` | `langfuse.observation.metadata.*` | — | — | — |
| `input` | `langfuse.observation.input` | `gen_ai.prompt`；`gen_ai.tool.call.arguments`（無其他 input 時） | `input.value` | `mlflow.spanInputs` |
| `output` | `langfuse.observation.output` | `gen_ai.completion`；`gen_ai.tool.call.result` | `output.value` | `mlflow.spanOutputs` |
| `model`* | `langfuse.observation.model.name` | `gen_ai.request.model`、`gen_ai.response.model` | `llm.model_name` | `model` |
| `modelParameters`* | `langfuse.observation.model.parameters`（JSON） | `gen_ai.request.*` | `llm.invocation_parameters.*` | — |
| `usage`* | `langfuse.observation.usage_details`（JSON） | `gen_ai.usage.*` | `llm.token_count.*` | — |
| `cost`*（USD） | `langfuse.observation.cost_details`（JSON） | `gen_ai.usage.cost`（存為 `total` key） | — | — |
| `prompt`* | `langfuse.observation.prompt.name` 或 `langfuse.prompt.name`；`…prompt.version`（int） | — | — | — |
| `completionStartTime`* | `langfuse.observation.completion_start_time`（ISO 8601） | — | — | — |
| `version` | `langfuse.version` | — | — | — |
| `environment` | `langfuse.environment` | — | — | `deployment.environment`、`deployment.environment.name` |
| parent | — | — | — | OTel parent span context |

\* Generation only。`llm.*` 歸為 OpenInference 是推測（文件只對 `input.value`/`output.value` 標 OpenInference）。Vercel AI SDK `ai.*`、Pydantic Logfire、OpenLLMetry `traceloop.*`、OpenLIT 專屬屬性的 mapping 未查證。

Metadata 落點（[otel](https://langfuse.com/integrations/native/opentelemetry#metadata-mapping)）：

| 來源 | 落點 | 可 filter |
|---|---|---|
| `langfuse.trace.metadata.*` / `langfuse.observation.metadata.*` | `metadata.<key>`（top-level） | 是 |
| 未映射的 span attributes | `metadata.attributes.*` | 否 |
| Resource attributes | `metadata.resourceAttributes.*` | 否 |
| Instrumentation scope | `metadata.scope.name`（[advanced-features](https://langfuse.com/docs/observability/sdk/advanced-features#filtering-by-instrumentation-scope)） | — |

Ingestion transformations（寬鬆接收、改寫不拒收）（[otel](https://langfuse.com/integrations/native/opentelemetry#ingestion-transformations)）：
1. 接受的 `langfuse.observation.type`：`span generation event embedding agent tool chain retriever guardrail evaluator`。
2. 不認得的 type（typo、`llm`）→ 其他 convention（`gen_ai.operation.name`）→ model fallback → `span`；合法明確 type 永遠勝出。
3. 缺 `startTimeUnixNano` 或 `endTimeUnixNano` → 用另一端補（duration 0）；兩者皆缺 → 都設 ingest time。

其他：root span 必須送到 backend 才能正確建 trace，Collector filterprocessor 可能造成不完整 trace（[otel](https://langfuse.com/integrations/native/opentelemetry#filtering-spans-sent-to-langfuse)）；trace attribute 跨服務傳遞建議 OTel Baggage + `BaggageSpanProcessor`（勿放敏感資料）（[otel](https://langfuse.com/integrations/native/opentelemetry#recommended-use-opentelemetry-baggage-for-propagation)）。

#### Legacy → v4 對照與 migration checklist

| Legacy | v4 OTel |
|---|---|
| Trace record | 共用 OTel trace ID，無獨立 entity |
| Trace name / user / session / tags / release / version / environment | 對應 `langfuse.*`，複製到每個需查詢的 span |
| Trace metadata | `langfuse.trace.metadata.<key>` |
| Trace input/output | root span `langfuse.observation.input/output` |
| Observation（span/generation/event…） | OTel span + `langfuse.observation.type` |
| Parent observation ID | OTel parent span context |
| Create + update events | 記憶體中組完整 span，結束後 export 一次 |
| Score event | Scores SDK/API，**非** OTLP span |

來源：[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#map-legacy-events-to-otel-spans)。Checklist：OTLP/HTTP + Basic + `x-langfuse-ingestion-version: 4`；每 operation 一個完整 span（合法 trace/span ID、timing、parent）；trace-wide context 複製到每個 span；span 只 export 一次；evaluation 以 observation 為目標；cutover 前以 canary trace（root + 1 generation + 1 child）驗證 7 項（[checklist](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#v4-ready-ingestion-checklist)、[validate](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#validate-before-cutover)）。

Deprecated endpoints（相對 `/api/public`）（[deprecated-api-migration](https://langfuse.com/faq/all/deprecated-api-migration#quick-reference)）：

| Deprecated | Replacement |
|---|---|
| trace/observation events → `POST /ingestion` | `POST /otel/v1/traces` |
| `POST /traces`、`POST/PATCH /spans`、`POST/PATCH /generations`、`POST /events` | `POST /otel/v1/traces` |
| `POST /dataset-run-items` | Experiment runner SDK 或 OTel + experiment attributes |
| `score-create` via `POST /ingestion` | **不 deprecated**；v5/v6 SDK 改用 `POST /scores` |

- Python SDK v2、JS v3 及更舊走 legacy batch，Cloud 2026-11-16 起失效（[compatibility](https://langfuse.com/docs/compatibility#faq-cloud-cutover)）；Python v5 / JS v6 移除 `api.ingestion`（[changelog v5/v6](https://langfuse.com/changelog/2026-10-14-python-sdk-v5-js-sdk-v6)）。

#### Legacy `POST /api/public/ingestion`（已 sunset，供相容實作參考）

已不在 openapi.yml；Fern 定義於 commit `00b8271`（2026-10-14）移除（[commit](https://github.com/langfuse/langfuse/commit/00b8271ed06cbadf74cfe8f9d117c5898df8254f)）。以下取自最後版本 [ingestion.yml@5a31664](https://github.com/langfuse/langfuse/blob/5a31664cbc3008938f984f8cb7e690d13a465a4e/fern/apis/server/definition/ingestion.yml)（下稱 ING）與 server zod [types.ts](https://github.com/langfuse/langfuse/blob/763a8488e499f1fc250ab836aec068e6507eae9a/packages/shared/src/server/ingestion/types.ts)。

- Body：`{ batch: IngestionEvent[], metadata?: unknown }`；event envelope = `id`（UUID v4，用於 dedup）、`timestamp`（ISO 8601，需帶 offset；毫秒必要、微秒最佳）、`metadata?`、`type`、`body`（`body.id` 才是實際 trace/observation ID；更新＝同 body id、不同 event id）（ING L37-L51、L345-L355；types.ts L663-L667）。

| `type` | Body | 備註 |
|---|---|---|
| `trace-create` | `TraceBody` | upsert on id |
| `score-create` | `ScoreBody` | upsert；**cutover 後唯一仍接受者** |
| `span-create` / `span-update` | `CreateSpanBody` / `UpdateSpanBody` | |
| `generation-create` / `generation-update` | `CreateGenerationBody` / `UpdateGenerationBody` | |
| `event-create` | `CreateEventBody` | |
| `observation-create` / `-update` | `ObservationBody`（含 `type`） | Fern 註記 legacy |
| `agent-` `tool-` `chain-` `retriever-` `evaluator-` `embedding-` `guardrail-create` | — | 只在 server zod（types.ts L332-L351） |
| `sdk-log`、`dataset-run-item-create` | `{log, id?}` / `{runId, datasetItemId, …}` | 只在 server zod；`sdk-log` 在 `events_only` 下 400 |

| Body | 欄位 |
|---|---|
| `TraceBody` | `id timestamp name userId input output sessionId release version metadata tags[] environment public` |
| `OptionalObservationBody`（共用） | `traceId name startTime metadata input output level statusMessage parentObservationId version environment` |
| Span / Event | + `id`；Span 再 + `endTime` |
| Generation | + `completionStartTime model modelParameters(map) usage(IngestionUsage) usageDetails costDetails(map<string,double>) promptName promptVersion` |
| `ScoreBody` | `id traceId sessionId observationId datasetRunId name* environment queueId value* comment metadata dataType configId` |
| `UsageDetails` | `map<string,int>` 或 OpenAI Completion usage（`prompt_tokens…*_details`）或 OpenAI Responses usage（`input_tokens…*_details`） |

- 限制與回應：文件 batch 上限 **3.5 MB**（ING L35），⚠ 實作 `bodyParser.sizeLimit: "4.5mb"`（[ingestion.ts](https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/pages/api/public/ingestion.ts#L63-L64)）；輸入錯誤不回 4xx，回 **207** `{successes:[{id,status}], errors:[{id,status,message?,error?}], _deprecation?}`（ING L36、L414-L426）。
- Cloud cutoff 行為（原始碼測試）：混合 batch → 207，score 照收、trace event 以 **410** 列入 errors；無 score 的 batch → 整個 **410**；throttle → 503 + `Retry-After`；self-host 過渡可設 `LANGFUSE_MIGRATION_V4_WRITE_MODE=dual`（[servertest](https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/__tests__/server/unit/ingestion-write-mode.servertest.ts#L348-L460)）。
- 對照現行 `POST /api/public/scores`：全收 **202** `{message:"Accepted"}`；部分 **207** `{accepted, rejected, errors:[{message}]}`，勿自動重試 207 batch（[openapi](https://langfuse.com/openapi.yml)）。

#### Limits（Cloud）

- Rate limit（Hobby / Core / Pro·Enterprise）：Tracing bucket（`/ingestion`、`/otel`）1,000 / 4,000 / 20,000 req/min；General API（含 Observations v2、MCP）30 / 100 / 1,000 req/min；Metrics API v2 100 req/day / 100 req/hr / 500 req/hr；Trace deletion 50 / 200 / 1,000 req/day（每次 ≤ 1,000 IDs）；payload 5 MB per request/response（[api-limits](https://langfuse.com/faq/all/api-limits)）。
- 超限 `429` + `Retry-After`；以 organization × bucket 計、fixed window；self-hosted 無硬限；Cloud OTel 實際 body 上限未查證（同上）。

### 4.3 SDK 與框架整合

#### 版本與相容性

- 主版號 Python **v5**（v5.3.0，2026-12-02）、JS/TS **v6**（v6.2.0，2026-12-02），兩者皆為維護版（API spec 同步、bug fix）（[py](https://github.com/langfuse/langfuse-python/releases/tag/v5.3.0)、[js](https://github.com/langfuse/langfuse-js/releases/tag/v6.2.0)）；v5/v6 於 2026-10-14 發佈，Python 首個 release 為 v5.0.1（v5.0.0 不存在）（[changelog](https://langfuse.com/changelog/2026-10-14-python-sdk-v5-js-sdk-v6)、[v5.0.1](https://github.com/langfuse/langfuse-python/releases/tag/v5.0.1)）。
- Server 需求：v5/v6 需 Cloud 或 self-hosted ≥ **v4.59.0**；Python v3/v4、JS v4/v5 需 ≥ 3.63.0；real-time 門檻 Python ≥ 4.7.0、JS ≥ 5.4.0（[sdk overview](https://langfuse.com/docs/observability/sdk/overview)、[v4 changelog](https://langfuse.com/changelog/2026-08-17-langfuse-v4)）。
- 官方只維護 Python 與 JS/TS；其他語言（Java、.NET、Go、Ruby、Rust…、JetBrains Tracy）走 OTLP（[sdk overview](https://langfuse.com/docs/observability/sdk/overview)）。

#### 共通架構

- 兩個 SDK 都建立在 OTel 上；OTel trace ID = Langfuse trace ID；span → observation（[sdk overview](https://langfuse.com/docs/observability/sdk/overview)）。「幾乎不增加 latency」「不會弄壞你的應用」屬官方文件中的行銷語氣（同上）。三種 instrumentation：context manager、observe wrapper/decorator、manual observations，可混用並與 native integrations 巢狀（[instrumentation](https://langfuse.com/docs/observability/sdk/instrumentation)）。
- **Default span filter**（Python v4+ / JS v5+）只 export：`langfuse-sdk` scope、帶 `gen_ai.*` attribute、或已知 LLM scope（`openinference.*` `langsmith` `haystack` `litellm` `agent_framework` `strands-agents` `vllm` `opentelemetry.instrumentation.anthropic`）。`should_export_span`/`shouldExportSpan` 會**整個取代**預設，需與 `is_default_export_span`/`isDefaultExportSpan` 組合；過濾 parent 可能產生 orphaned observation（[advanced-features](https://langfuse.com/docs/observability/sdk/advanced-features#filtering-by-instrumentation-scope)）。
- Sampling：client-side、以 trace 為單位，`LANGFUSE_SAMPLE_RATE`/`sample_rate`，預設 1；JS 遵循 OTel sampler（[sampling](https://langfuse.com/docs/observability/features/sampling)）。Batching：`flush_at`/`flushAt`、`flush_interval`/`flushInterval`（秒）；預設值未查證；flush 遇網路錯誤 log + retry，不 throw；serverless 必須明確 flush（[queuing-batching](https://langfuse.com/docs/observability/features/queuing-batching)）。

#### Python v5 vs JS/TS v6

| 面向 | Python v5 | JS/TS v6 |
|---|---|---|
| Runtime | Python ≥ 3.11（3.10 會裝到 v4）；Pydantic v2 | Node.js ≥ 22（ES2022）；browser/edge 不壓縮 |
| OTel 設定 | client 初始化時自動設定 | 自行 `NodeSDK({ spanProcessors: [new LangfuseSpanProcessor()] })`；`@opentelemetry/sdk-node@>=0.202.0 <0.300.0`；Next.js 需 `@vercel/otel` v2+ |
| Context manager / wrapper | `start_as_current_observation(as_type=…)`、`@observe()` | `startActiveObservation(name, cb, {asType})`、`observe(fn, {...})` |
| Manual | `start_observation()`，必須 `.end()` | `startObservation(name, attrs, {asType, parentSpanContext})`，必須 `.end()` |
| Propagation | `propagate_attributes(user_id, session_id, metadata, version, tags, trace_name, environment, as_baggage=)` | `propagateAttributes({userId, sessionId, metadata, version, tags, traceName}, cb)` |
| Trace IO | 更新 root observation（移除 `set_current_trace_io()`） | 同（移除 `setActiveTraceIO()`、`createTraceAttributes()`） |
| Masking | `mask_otel_spans`（推薦，export 階段、sparse patch）／`mask`（legacy） | `LangfuseSpanProcessor({ mask })`，作用於 input/output/metadata |
| Lifecycle | `flush()`、`shutdown()`（有 `atexit` hook） | `forceFlush()`、`exportMode: "immediate"`、Vercel `after()` |
| Scores | 批次 `POST /api/public/scores`；`api.scores.create` 收 list | 每批 ≤ 100；score 方法不再 throw；收 array |
| 移除 | `api.trace.*`、`api.sessions.*`、`api.legacy.*`、`api.ingestion.batch`、`blocked_instrumentation_scopes` | 同左 + `LangfuseClient` 頂層 alias、dataset item `link()` |
| Under the hood | metadata JSON-encoded；span batch gzip（`LANGFUSE_OTEL_COMPRESSION=none` 關閉）；experiment 經 OTel | 同左 |

來源：[instrumentation](https://langfuse.com/docs/observability/sdk/instrumentation)、[py-v4-to-v5](https://langfuse.com/docs/observability/sdk/upgrade-path/python-v4-to-v5)、[js-v5-to-v6](https://langfuse.com/docs/observability/sdk/upgrade-path/js-v5-to-v6)、[sdk overview](https://langfuse.com/docs/observability/sdk/overview)、[masking](https://langfuse.com/docs/observability/features/masking)。

- `mask_otel_spans` 細節：只能改 span attributes（不能改 name/IDs/parent/resource/events/links/scope）；hook 拋例外 → **整個 export batch 丟棄**；單一 patch 無效只丟該 span；送到其他 exporter 的是未遮蔽副本（[masking](https://langfuse.com/docs/observability/features/masking)）。Server-side masking 未查證。
- JS multi-project：固定 project 用多個 processor；per-request 用 `setLangfuseTracerProvider` + `withLangfuseProject`（請求外的 span 被丟、第三方 instrumentation 不 route）（[advanced-features](https://langfuse.com/docs/observability/sdk/advanced-features)）。Python multi-project 為 experimental（同上）。
- JS 套件：`@langfuse/core`、`client`、`browser`（public key 送 score）、`tracing`、`otel`（Node ≥ 22）、`openai`、`langchain`；另見 `@langfuse/vercel-ai-sdk`、`@langfuse/cli`；全部同步發版（[sdk overview](https://langfuse.com/docs/observability/sdk/overview)、[get-started](https://langfuse.com/docs/observability/get-started)）。Deno / Cloudflare Workers 支援程度未查證。
- 環境變數：`LANGFUSE_PUBLIC_KEY` `LANGFUSE_SECRET_KEY` `LANGFUSE_BASE_URL` `LANGFUSE_SAMPLE_RATE` `LANGFUSE_FLUSH_AT` `LANGFUSE_FLUSH_INTERVAL` `LANGFUSE_DEBUG` `LANGFUSE_LOG_LEVEL`(JS) `LANGFUSE_TRACING_ENVIRONMENT` `LANGFUSE_RELEASE` `LANGFUSE_OBSERVE_DECORATOR_IO_CAPTURE_ENABLED` `LANGFUSE_OTEL_COMPRESSION`；Python 不讀 `.env`；完整清單未查證（[sdk overview](https://langfuse.com/docs/observability/sdk/overview)、[advanced-features](https://langfuse.com/docs/observability/sdk/advanced-features)）。

#### 框架整合

- **行銷宣稱**：「Connect Langfuse with 100+ LLM providers, frameworks, and tools」、「the most open and flexible platform」（[integrations](https://langfuse.com/integrations)）。
- 依 [llms-integrations.txt](https://langfuse.com/llms-integrations.txt) 計**頁數**（非產品數，同產品可多頁）共 **149**：native 3、frameworks 46（LangChain/LangGraph callbacks、LlamaIndex、OpenAI Agents SDK、Vercel AI SDK、Pydantic AI、CrewAI、AutoGen、Google ADK、Claude Agent SDK、Mastra、Strands、Spring AI、Temporal…）、model-providers 35、developer-tools 15（Claude Code、Codex、Cursor、Copilot…）、gateways 9（LiteLLM Proxy、OpenRouter、Portkey、Helicone…）、no-code 14（Dify、Flowise、Langflow、n8n…）、other 16、analytics 4、memory 3、clickhouse 4；去重後產品數未查證。frameworks 中描述明寫 OpenTelemetry 的 17 頁，其餘接法未逐頁查證。SDK 內建 wrapper：`@langfuse/openai`、`@langfuse/langchain`、`@langfuse/vercel-ai-sdk`、Python `langfuse.openai`、`langfuse.langchain`（[sdk overview](https://langfuse.com/docs/observability/sdk/overview)）。
- 官方列舉相容 instrumentation：OpenLIT、OpenLLMetry、OpenInference、MLflow；OTel-powered 框架：smolagents、CrewAI、AutoGen、Semantic Kernel、Pydantic AI、Spring AI、Strands、LlamaIndex（[otel](https://langfuse.com/integrations/native/opentelemetry#instrumentation-libraries)）。多個 `*-gateway` 頁對應 Langfuse AI Gateway，細節未查證。

### 4.4 Tracing UI

> 多數下列功能只在 v4 data model 上提供（Cloud 2026-11-16 後只剩 v4）（[v4 changelog](https://langfuse.com/changelog/2026-08-17-langfuse-v4)）。

#### 表格、篩選、搜尋

- **Filter search bar**（v4）：Observations / Traces 表上方一行文字，與側欄 filter 雙向同步、序列化到 URL、自動完成（[filter-search-bar](https://langfuse.com/docs/observability/features/filter-search-bar)）。語法：`level:ERROR type:TOOL`（隱含 AND）、`latency:>2`、`cost:>=0.01`、`name:*checkout*`、`name:=checkout`、`-environment:production`、`level:(ERROR OR WARNING)`、`tags:(billing AND urgent)`、`metadata.latency_ms:>200`、`scores."Answer Relevance":>=0.9`、`has:endTime`；裸字詞搜 ids/names/input/output，`input:`/`output:` 限定。別名：`env user session model prompt cost tokens tags status ttft tps dataset experiment`；`!` 與小寫 `and/or/not` 會報錯；Saved Views 照常可用（同上）。
- **Ask AI**（自然語言 filter）：beta、**預設關閉**，org owner/admin 啟用；附上已載入欄位/值快照，捏造欄位會在套用前丟掉（同上）。2025-09-30 初版 changelog 寫「Powered by AWS Bedrock with zero data retention」（[changelog](https://langfuse.com/changelog/2025-09-30-natural-language-filters)）。
- **Full-text search**：ClickHouse text index，**token/整字比對**（`error` 不命中 `errors`），多字詞視為片語；API `matches` 見 4.1；單獨對 input/output 用 `contains`/`starts with`/`ends with` 回 400（除非同請求另有 `=` 或 `matches`）（[full-text-search](https://langfuse.com/docs/observability/features/full-text-search)）。⚠ 文件內部不一致：開頭說可搜 metadata，UI 段只寫 input/output（同上）。
- **Saved views**：Traces、Observations、Scores、Sessions、Datasets 五表；儲存 filter/欄位/順序/搜尋/排序，有 permalink（[changelog](https://langfuse.com/changelog/2025-05-20-save-table-views)）。
- **Peek view**（`J`/`K`/`Esc`）、**Select All**（跨頁選取，加入 annotation queue）、批次加入 dataset；其他批次操作清單未查證（[peek](https://langfuse.com/changelog/2025-03-21-table-peek-view)、[select-all](https://langfuse.com/changelog/2025-02-11-tables-select-all)、[llms-changelog](https://langfuse.com/llms-changelog.txt)）。
- **Chart any table**：Observations 表 Table | Chart 切換；圖型 Line/Area/Bars/Ranked/Pie/Number；Metric Count/Latency/Cost/Tokens；Latency agg Avg/p50/p95/p99/Max/Min，Cost/Tokens Sum/Avg/p95/Max；Breakdown Total/Model/Name/Level/Type/Environment；數值、scores、metadata、comments、全文、`has:` filter 無法套用到圖；「Add to dashboard」不存時間範圍（[events-table-charts](https://langfuse.com/docs/observability/features/events-table-charts)）。
- **Pulse**：Observations 表上方長條圖，Count / Cost / Latency（p95 預設）；平方根尺度；bucket 1 分鐘–1 週；點選或拖曳縮放時間範圍；遇不可套用 filter 時整條停用（[pulse](https://langfuse.com/docs/observability/features/pulse)）。

#### Trace 詳細頁

- 分頁 **Tree / Timeline / Graph**（[agent-graphs](https://langfuse.com/docs/observability/features/agent-graphs)）；每層顯示彙總 latency 與 cost 並上色（[llms-changelog](https://langfuse.com/llms-changelog.txt)）；Tree 互動細節未查證。
- **Responsive Timeline**（2026-08-28）：雙軸塞入可視區、縮小時每列成一條線且以顏色表示 type、pinch/⌘-scroll 縮放、雙擊 fly-to、拖曳選時間、Fit；同一 renderer 用於 panel/peek/手機；「twelve spans or twelve hundred」為行銷宣稱（[changelog](https://langfuse.com/changelog/2026-08-28-responsive-timeline)）。Redesigned trace view 2026-11-20（[changelog](https://langfuse.com/changelog/2026-11-20-redesigned-trace-view)）。
- **Agent Graph**：任一 observation type 非 `span/event/generation` 時依時間與巢狀自動推斷，或使用 LangGraph integration；兩種模式——**Aggregated**（預設，節點＝不重複步驟名稱，重複呼叫合併計數如 `retrieve_docs (3/3)`，迴圈畫成 cycle）與 **Expanded**（節點＝每次實際呼叫，迴圈展開成 DAG）（[agent-graphs](https://langfuse.com/docs/observability/features/agent-graphs)）。
- I/O 呈現：JSON viewer、ChatML Pretty、Markdown；缺 usage 時 generation header 顯示 `usage not submitted` / `no cost` 警告（[retiring-tokenization](https://langfuse.com/changelog/2026-11-06-retiring-tokenization)）。**Log View** 官方文件未查證，僅原始碼註解見「Preview, Log View [v4 only], Scores」（[ObservationDetailView.tsx](https://github.com/langfuse/langfuse/blob/main/web/src/components/trace/components/ObservationDetailView/ObservationDetailView.tsx)，非官方文件）。
- **Comments**：traces/observations/sessions/prompts；drawer、Markdown、@mention（email 通知）、emoji reactions；只能刪自己的（admin 也不行）；JSON Beta view 可錨定選取文字，資料更新後標 detached；API `GET/POST /api/public/comments`（[comments](https://langfuse.com/docs/observability/features/comments)）。 **Corrections**：每 trace/observation 一個 corrected output，存成 score `dataType: "CORRECTION"`、`name: "output"`；讀 `GET /api/public/v3/scores?dataType=CORRECTION`（[corrections](https://langfuse.com/docs/observability/features/corrections)）。
- **Public sharing**：`get_trace_url()`/`getTraceUrl()`；UI「Make Public」或 SDK `set_current_trace_as_public()`；2026-11-19 起 org 可停用（Hobby/Core 不提供、Pro 需 Teams add-on），self-host `LANGFUSE_DISABLE_PUBLIC_SHARING=true`（[url](https://langfuse.com/docs/observability/features/url)、[changelog](https://langfuse.com/changelog/2026-11-19-disable-public-sharing)）。

#### Sessions / Users / 其他

- Session view：replay、public link、bookmark、UI scores（[sessions](https://langfuse.com/docs/observability/features/sessions)）；2026-10-13 改為跨 trace 連續對話，Sessions 表新增 Tool Names (Available/Called)、Tool Calls filter（[changelog](https://langfuse.com/changelog/2026-10-13-redesigned-session-view)）；**2026-12-01 Unified trace & session view**：trace 新增 Messages 視圖，session 新增 tree/timeline/graph，同 drawer 切換 Trace/Session（[changelog](https://langfuse.com/changelog/2026-12-01-unified-trace-session-view)）。 Users 頁：first/last event、trace 數、tokens、cost；deep link `/project/{projectId}/users/{userId}`（[users](https://langfuse.com/docs/observability/features/users)）。User feedback 以 score 記錄，前端用 `LangfuseBrowserClient` + 只有 score 權限的 key（[user-feedback](https://langfuse.com/docs/observability/features/user-feedback)）。
- **Alerts**：來源 Observations / Scores / Billable units；運算子 `> ≥ < ≤ = ≠`，Alert 必填、Warning 選填；5 種 no-data 模式；重複通知 1–10,080 分鐘；Slack、PagerDuty、Webhook（HMAC）、GitHub Actions；Cloud 上限 Hobby 2 / Core 20 / Pro 50 / Enterprise 100，self-host v4 不限（[alerts](https://langfuse.com/docs/observability/features/alerts)）。
- **Topics**（2026-11-24 beta）：LLM 摘要 → embedding → 分群 → 命名；facet Intent/Sentiment/Outcome/Issues；建議 ≥ 150 traces；模型費用由使用者供應商收取（[topics](https://langfuse.com/docs/observability/features/topics)）。**Halo**：自然語言問答助理，2026-06-19 Cloud beta（[llms-changelog](https://langfuse.com/llms-changelog.txt)）。

### 4.5 Metrics / Dashboards

#### Custom Dashboards（UI）

- Widget = Data source（traces、observations、scores numeric/categorical/boolean、billable units）+ metrics + dimensions + filters + chart type；dashboard 可拖放縮放；內建 Latency / Cost / Usage dashboards，首次修改自動複製到專案；Home 頁本身是可指定的 dashboard（[custom-dashboards](https://langfuse.com/docs/metrics/features/custom-dashboards)）。 匯出入：widget `{"$langfuseWidget": true, "version": 1, …}`、dashboard `{"$langfuseDashboard": true, "version": 1, …}`，不含 DB id，可跨 project/instance 貼上；CSV 下載；widget 的 environment filter 覆寫 dashboard selector（同上）。 「Real-Time Updates」「Flexible Query Engine」「powerful」為**行銷宣稱**，未給刷新頻率；「Cost and Latency … broken down by … geography …」為**行銷宣稱**，Metrics API v2 無 geography 維度（[custom-dashboards](https://langfuse.com/docs/metrics/features/custom-dashboards)、[metrics overview](https://langfuse.com/docs/metrics/overview)、[openapi](https://langfuse.com/openapi.yml)）。
- **v4 dashboard 行為變化**（[dashboard-changes-in-v4](https://langfuse.com/faq/all/dashboard-changes-in-v4)）：trace 數改為 `uniq(trace_id)`（近似值）；Home「Traces by time」→「Observations by time」；trace 時間 bucket 用 root observation `start_time`；舊 SDK 資料產生合成 root `t-{traceId}`；score histogram 改 server 端計算；空字串與 NULL 視為相同；高基數維度須 top-N 且不能用於 time series；不能新建依賴 traces view 的 widget；widget 帶 `min_version`，`costByType`/`usageByType` 為 v4-only measure。

#### Metrics API v2：`GET /api/public/v2/metrics`

- 所有方案可用；self-hosted 需 v4（v3 只能用 v1）；real-time 條件同 4.2（[metrics-api](https://langfuse.com/docs/metrics/features/metrics-api)）。
- `query` 為 URL 參數中的 JSON（[openapi](https://langfuse.com/openapi.yml)）：

```
{ view*, dimensions:[{field}], metrics*:[{measure, aggregation}],
  filters:[{column, operator, value, type, key?}], timeDimension:{granularity},
  fromTimestamp*, toTimestamp*, orderBy:[{field, direction}], config:{bins, row_limit} }
```

| 項目 | 值 |
|---|---|
| views | `observations` `scores-numeric` `scores-boolean` `scores-categorical` `billable-units`（**v2 移除 `traces` view**） |
| aggregations | `sum avg count max min p50 p75 p90 p95 p99 histogram` |
| granularity | `auto`（約 50 buckets）`minute hour day week month` |
| config | `row_limit` 預設 100（1–1000）；`bins` 預設 10（1–100） |
| orderBy 名稱 | `{aggregation}_{measure}`（如 `sum_totalCost`）、`time_dimension` |
| filter types | `datetime string number stringOptions categoryOptions arrayOptions stringObject numberObject boolean null`；metadata 用 `*Object` + `key` |
| operators | string `= contains "does not contain" "starts with" "ends with"`；options `any of`/`none of`（array 另有 `all of`）；number `= > < >= <=`；boolean `= <>`；null `is null`/`is not null` |

來源：[openapi](https://langfuse.com/openapi.yml)、[metrics-api](https://langfuse.com/docs/metrics/features/metrics-api)。

| View | Dimensions | Measures |
|---|---|---|
| `observations` | `environment type name level version tags release traceName traceRelease traceVersion providedModelName promptName promptVersion isRootObservation startTimeMonth` | `count latency streamingLatency inputTokens outputTokens totalTokens outputTokensPerSecond tokensPerSecond inputCost outputCost totalCost timeToFirstToken countScores`（latency **ms**、cost USD） |
| `scores-*` | `environment name source dataType configId timestampMonth timestampDay value traceName tags traceRelease traceVersion observationName observationModelName observationPromptName observationPromptVersion` | `count value`；boolean 另有 `booleanValue`（avg(value) = true-rate）；categorical 用 `stringValue`、只有 `count` |
| `billable-units` | `unitType`（trace/observation/score/topic_facet_summary）、`environment` | `count`；依 `ingested_at`，刪除/retention 不減少，不回填（[changelog](https://langfuse.com/changelog/2026-11-30-billable-units-dashboards-alerts)） |

來源：[openapi](https://langfuse.com/openapi.yml)。注意單位差異：Observations API v2 的 `latency` 為**秒**，Metrics API 的 latency 為 **ms**（[openapi](https://langfuse.com/openapi.yml)）。

- 高基數維度：`id traceId userId sessionId parentObservationId`（scores view 為 `observationId`）。⚠ 文件矛盾：docs 說設 `config.row_limit` + `orderBy` metric `desc` + 不設 `timeDimension` 時可做 top-N 分組（[metrics-api](https://langfuse.com/docs/metrics/features/metrics-api)）；openapi 說不能作為 grouping dimension、會回 400（[openapi](https://langfuse.com/openapi.yml)）。 ⚠ openapi 的 `scores-numeric` 描述寫「numeric and boolean score data」，但另有獨立 `scores-boolean` view（[openapi](https://langfuse.com/openapi.yml)）。 `isRootObservation=true` 含無 parent 的實體 root 與 SDK parent 被過濾的 app root（[metrics-api](https://langfuse.com/docs/metrics/features/metrics-api)）。

#### v1 / daily metrics 移除與遷移

- `GET /api/public/metrics`（v1）與 `/metrics/daily` 於 **Cloud 2026-11-16 移除**；self-hosted 保留但只收 security patch（[deprecated-api-migration](https://langfuse.com/faq/all/deprecated-api-migration)）。 重現 daily：`view: observations` + `granularity: "day"` + `dimensions: providedModelName` + `count`、`sum(totalCost)`、`sum(totalTokens)`；trace 數改用 `isRootObservation = true` filter 後計數；per-trace 成本以 `traceId` 加總 `totalCost`（同上）。

#### Dashboards / Widgets API（unstable）

- 2026-07-17 推出，`/api/public/unstable/dashboards`（CRUD）、`/dashboards/{id}/placements`、`/dashboard-widgets`；CLI、MCP（13 tools）、Halo 共用；**unstable 可能變動**（[changelog](https://langfuse.com/changelog/2026-07-17-dashboard-and-widget-operations-in-api)）。 Widget 欄位 `name view dimensions metrics[{measure, agg}] filters chartType chartConfig`；不能以 `view: traces` 新建；aggregation 比 Metrics API 多 `uniq`；`chartType` ∈ `LINE_TIME_SERIES AREA_TIME_SERIES BAR_TIME_SERIES HORIZONTAL_BAR VERTICAL_BAR PIE NUMBER HISTOGRAM PIVOT_TABLE`；另有 markdown widget（≤ 100,000 字元）與 multi-query widget（1–5 query、≤ 5 formula）（[openapi](https://langfuse.com/openapi.yml)）。⚠ dashboards 文件只列 Line/Bar/Time Series/Pie 4 種，少於 API 的 9 種（[custom-dashboards](https://langfuse.com/docs/metrics/features/custom-dashboards)）。 Placement：**12 欄 grid**，`x`/`y` 從 0 起，預設 6×6；不給位置附加在最下方；重疊**不拒絕**；重複 id → 409（[openapi](https://langfuse.com/openapi.yml)）。 其他出口：PostHog（每小時同步）、Mixpanel 匯出；MCP Apps 圖表（2026-12-02）（[llms-changelog](https://langfuse.com/llms-changelog.txt)）。

### 4.6 Cost 與 model price

#### 計算模型

- 只有 `generation` 與 `embedding` 記錄 usage/cost，皆依 usage type 拆分（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）。 Usage 必須 ingest；cost = **ingested**（直接送）或 **inferred**（usage × model definition 價格），兩者都有時 ingested 優先（同上）。 **在 ingestion 時計算**：價格變更只影響之後寫入的資料，已存 cost 不重算（同上）。 **Tokenizer 推算停用（2026-11-06）**：不再從 input/output 估算 token；無 usage 也無 cost 時**不計算成本**；只套用於新寫入與 reprocessing，歷史資料不重寫（[retiring-tokenization](https://langfuse.com/changelog/2026-11-06-retiring-tokenization)）。openapi 的 `tokenizerId`（`openai`/`claude`）與 `tokenizerConfig` 標「Legacy… Ingestion no longer uses it」（[openapi](https://langfuse.com/openapi.yml)）。

#### Usage 正規化

| Usage 來源 | 處理 |
|---|---|
| Langfuse integrations / SDK wrappers | 自動正規化 |
| OTel `gen_ai.usage.*` / `llm.token_count.*` | 從 `input` 扣除 cache reads/writes |
| OpenAI usage schema | 只在物件**只含** OpenAI 欄位時正規化：`prompt_tokens→input`、`completion_tokens→output`、`total_tokens→total`、`prompt_tokens_details.*→input_*`、`completion_tokens_details.*→output_*`（details 從 input/output 扣除）；多任何 key（如 gateway 的 `cost`）就原樣當 flat keys |
| Flat `usage_details` / `langfuse.observation.usage_details` | **原樣儲存**，必須已是互斥 bucket |

來源：[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)。Usage type 為自由字串，例：`input output cache_read_input_tokens cached_tokens audio_tokens input_cached_tokens output_reasoning_tokens`；openapi 常見 key：`input output total request image`；Model `unit` ∈ `CHARACTERS TOKENS MILLISECONDS SECONDS IMAGES REQUESTS`（同上、[openapi](https://langfuse.com/openapi.yml)）。OpenRouter 與 LiteLLM 回應中的 cost 會直接擷取（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）。

#### Model definitions 與匹配

- `matchPattern` 是 **Postgres regex**，比對 generation 的 `model`；精確比對建議 `(?i)^modelname$`（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)、[openapi](https://langfuse.com/openapi.yml)）。 解析順序：**Project > Organization > Langfuse**，先比層級再比具體程度（專案的 `(?i)^gpt-4o` 會吃掉 `gpt-4o-mini`）；同層平手：start date 最新者優先（無日期排最後），再比最近更新；**不跨定義 fallback**，勝出 model 沒定價的 usage type 就維持未定價（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）。
- ⚠ 文件矛盾（`startDate`）：docs 寫「sort key only; **not compared** against the generation timestamp」（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）；openapi `Model.startDate` 寫「Apply only to generations which are newer than this ISO date」（[openapi](https://langfuse.com/openapi.yml)）。
- Organization model definitions（2026-11-27）：*Organization Settings > Models* 設一次全專案繼承；可 Clone to organization / project；「Test Model Match」；Owner/Admin 管理並寫 audit log（[changelog](https://langfuse.com/changelog/2026-11-27-organization-model-definitions)）。 預設價格在 OSS repo `worker/src/constants/default-model-prices.json`，每日自動 audit 比對供應商文件後開 PR；Cloud 每個 release 更新，self-hosted 需升級才拿到（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）。

#### Pricing tiers

| 項目 | 規則 |
|---|---|
| Tier 欄位 | `name isDefault priority conditions prices` |
| Default tier | 每 model **剛好一個**，`priority: 0`、conditions 為空 |
| 評估 | priority 由小到大，第一個**所有條件成立**者勝出；都不成立用 default |
| usage 條件 | `usageDetailPattern`（regex）匹配的 usage keys 加總後以 `gt gte lt lte eq neq` 比較門檻；預設不分大小寫 |
| attribute 條件 | `source` ∈ `model_parameters`/`metadata`，頂層 `key`，運算子 `in`，字串比較；**不支援巢狀** |
| 價格單位 | USD per unit，`{"input": 0.000003}` = $3 / 1M tokens |
| 上限（org model） | ≤ 50 tiers、每 tier ≤ 100 usage keys、各 tier 定價 key 須同 default、`matchPattern` ≤ 1,000 字元、`modelName` ≤ 255 字元 |
| 記錄 | observation 上的 `usagePricingTierName` |

來源：[openapi](https://langfuse.com/openapi.yml)、[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)。例：Claude Sonnet 4.5「Large Context」tier 條件 `input > 200000`；OpenAI Fast mode `service_tier ∈ {fast, priority}`（同上）。

#### Models API

| Endpoint | 說明 |
|---|---|
| `GET/POST /api/public/models`、`GET/PUT/DELETE /api/public/models/{id}` | 專案層級；回 `scope`（`PROJECT`/`ORGANIZATION`/`LANGFUSE`），只有 PROJECT 可改，對 org model PUT → 403；`isLangfuseManaged` deprecated |
| `GET/PUT /api/public/organizations/models`、`GET/DELETE …/{id}` | 需 org-scoped API key；`scope` 參數 `ORGANIZATION`（預設）/`LANGFUSE`/`ALL`；PUT 依 `modelName` upsert；送舊欄位（inputPrice、unit、startDate、tokenizerId…）被拒 |
| Model 欄位 | `id modelName matchPattern startDate unit inputPrice* outputPrice* totalPrice* tokenizerId* tokenizerConfig* scope isLangfuseManaged* createdAt prices* pricingTiers`（* deprecated/legacy；tiered 時 flat 欄位由 default tier 回填） |
| 建立限制 | `pricingTiers` 與 flat prices 二選一；tier name 與 priority 不可重複；每 tier 至少一個價格 |

來源：[openapi](https://langfuse.com/openapi.yml)、[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)。

- 看不到 cost 的常見原因：無 usage 也無 cost、model 未匹配、定義變更只影響新資料、type 不是 generation/embedding（[token-and-cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking)）。新模型「day-1 價格支援」屬 changelog 行銷語氣（[llms-changelog](https://langfuse.com/llms-changelog.txt)）。AI Gateway（2026-11-04 beta）可依 user/key/model 追蹤成本並設 budget，細節未查證（同上）。

#### 文件矛盾彙整（本節涉及）

| 主題 | 說法 A | 說法 B |
|---|---|---|
| 未送 v4 header 的延遲 | 10 分鐘（[otel](https://langfuse.com/integrations/native/opentelemetry#real-time-ingestion)） | 15 分鐘（[public-api](https://langfuse.com/docs/api-and-data-platform/features/public-api#v2)、[metrics-api](https://langfuse.com/docs/metrics/features/metrics-api)） |
| 同 ID 同 start time 保留哪版 | 較早不完整版（[migration-to-v4](https://langfuse.com/integrations/native/opentelemetry/migration-to-v4)） | 最後處理版（[tracing-data-updates](https://langfuse.com/faq/all/tracing-data-updates#traces-and-observations)） |
| Legacy batch 上限 | 3.5 MB（ING L35） | 實作 4.5mb（[ingestion.ts](https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/pages/api/public/ingestion.ts#L63-L64)） |
| Model `startDate` | 只排序（docs） | 與 observation 時間比較（openapi） |
| 高基數維度 | 可 top-N（docs） | 回 400（openapi） |
| Dashboard chart types | 4 種（docs） | 9 種（openapi） |
| Full-text 範圍 | 含 metadata（頁首） | 只 input/output（UI 段） |

### 4.7 Scores 與 score configs

#### 定位與 targets
- Score 是存放所有評估結果的通用物件：human annotation、LLM judge、程式檢查、end-user feedback 都存成 score（[scores overview](https://langfuse.com/docs/evaluation/scores/overview)）。
- 每個 score 只能指向**一個** `Trace`、`Observation`、`Session` 或 `DatasetRun`，可選擇連到一個 `ScoreConfig` 做 schema 驗證（[data-model](https://langfuse.com/docs/evaluation/scores/data-model)）。
- Trace／observation score：`traceId` 必填、`observationId` 選填（掛 observation 時兩個都給）；session score 只給 `sessionId`。用 `traceId` 寫入時 trace 可以還沒建立，之後同 ID 的 trace 建立會自動連上（[scores-via-sdk](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk)）。
- 與 tags 分工：tag 在 tracing 時設定、之後不能改，描述「是什麼」；score 隨時可加，衡量「好不好」（[scores overview](https://langfuse.com/docs/evaluation/scores/overview)）。

#### Score data types

| `dataType` | 值 | 適用 / 限制 | 來源 |
|---|---|---|---|
| `NUMERIC` | float（如 `0.9`） | 連續判斷 | [overview](https://langfuse.com/docs/evaluation/scores/overview) |
| `CATEGORICAL` | 預定義 categories 中的字串 | 已知可能值的分類 | 同上 |
| `BOOLEAN` | `0` 或 `1` | pass/fail | 同上 |
| `TEXT` | 自由字串，1–500 characters | 質性筆記；**不支援** experiments、LLM-as-a-Judge、score analytics | 同上 |
| `CORRECTION` | 字串（修正後的 output） | 專供 Corrections，`name: "output"` | [corrections](https://langfuse.com/docs/observability/features/corrections)、[v3 changelog](https://langfuse.com/changelog/2026-06-10-scores-v3-api) |

- OpenAPI enum：`ScoreDataType` = `NUMERIC, BOOLEAN, CATEGORICAL, CORRECTION, TEXT`；`ScoreConfigDataType` = `NUMERIC, BOOLEAN, CATEGORICAL, TEXT`（**沒有 `CORRECTION`**，不能當 config 型別）；`ScoreSource` = `ANNOTATION, API, EVAL`（無獨立的 code-evaluator source）（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)）。data-model 頁只列四種型別。

#### Score 物件欄位（[data-model](https://langfuse.com/docs/evaluation/scores/data-model)）

| Attribute | Type | Required | 說明 |
|---|---|---|---|
| `id` | string | Yes | SDK 自動產生；可當 idempotency key |
| `name` | string | Yes | 例 `user_feedback`、`hallucination_eval` |
| `value` | number | No | numeric、boolean 必有；categorical 可有可無；text 不用 |
| `stringValue` | string | No | categorical、boolean（字串等價）、text；有 `configId` 時 categorical 自動填 |
| `dataType` | string | No | 有 `configId` 時依 config，否則手填 |
| `source` | string | Yes | 系統設定：`API`、`EVAL`、`ANNOTATION` |
| `comment` | string | No | feedback、eval reasoning、筆記 |
| `traceId`/`observationId`/`sessionId`/`datasetRunId` | string | No | 目標（四選一） |
| `configId` | string | No | 對應 ScoreConfig |

- 其他頁提到的欄位：`timestamp`（idempotency 用）（[scores-via-sdk](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk)）；`metadata`、`environment`、`projectId`、`createdAt`、`updatedAt`、`authorUserId`、`queueId`（[v3 changelog](https://langfuse.com/changelog/2026-06-10-scores-v3-api)）。

#### Score configs
- 用途：統一團隊 scoring schema；UI 或 API 定義（[data-model](https://langfuse.com/docs/evaluation/scores/data-model)）。

| Attribute | Type | Required | 說明 |
|---|---|---|---|
| `id` | string | Yes | |
| `name` | string | Yes | |
| `dataType` | string | Yes | `NUMERIC`/`CATEGORICAL`/`BOOLEAN`/`TEXT` |
| `isArchived` | boolean | No | 預設 false |
| `minValue` / `maxValue` | number | No | 未設時為 -∞ / +∞ |
| `categories` | list | No | label/value 物件 list |
| `description` | string | No | |

- **文件矛盾**：docs 寫「Configs are immutable but can be archived (and restored anytime)」（[data-model](https://langfuse.com/docs/evaluation/scores/data-model)）；compare view changelog 寫「You can update score configs at any time」（行銷宣稱）（[changelog](https://langfuse.com/changelog/2025-10-23-annotate-from-compare-view)）；OpenAPI 有 `PATCH /api/public/score-configs/{configId}`（`scoreConfigs_update`）（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)）。PATCH 能改哪些欄位：未查證。

帶 `configId` 寫入的驗證（[scores-via-sdk](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk)）：

| 規則 | 內容 |
|---|---|
| Name | 必須等於 config name |
| dataType | 有給時必須等於 config dataType |
| NUMERIC | 值落在 min/max（未設視為 ±∞） |
| CATEGORICAL | 值須對應 config 某個 category；**只有給 config 時**才產生數值 mapping（如 `correct`→`4`） |
| BOOLEAN | 只接受 `0`/`1`（`3` 報錯）；`1` 推斷出字串 `True` |
| TEXT | 非空、≤500 characters（`""` 報錯） |
| 推斷 | 沒給 dataType 時：float→NUMERIC、字串→CATEGORICAL；有 config 依 config |
| 型別不符 | 報錯，例 `depth`+`NUMERIC`、`1`+`CATEGORICAL`、`true`+`BOOLEAN`、`0.9`+`TEXT` |

- 官方表格不一致：`0.9` + 無 dataType + boolean config 時文件寫推斷為 `BOOLEAN`/`True`（「Conditional on config validation」），與只接受 0/1 矛盾；實際行為未查證。

#### 寫入管道（[scores-via-sdk](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk)）

| 管道 | 呼叫 | 備註 |
|---|---|---|
| Python low-level | `langfuse.create_score(name, value, trace_id, observation_id, session_id, data_type, comment, score_id, config_id)` | boolean 要帶 `data_type="BOOLEAN"`，否則推斷成 NUMERIC |
| Python context | `span.score(...)`、`span.score_trace(...)`、`langfuse.score_current_span(...)`、`langfuse.score_current_trace(...)` | 自動帶當前 observation/trace |
| JS/TS `@langfuse/client` | `langfuse.score.create({ id, traceId, observationId, name, value, dataType, comment, configId })` | short-lived 環境要 `await langfuse.flush()` |
| REST | `POST /api/public/scores`，body 是 **JSON array** | Basic Auth（pk 為 username、sk 為 password） |
| Browser `@langfuse/browser` | `new LangfuseBrowserClient({ publicKey, baseUrl })` → `await langfuse.score({...})` | 立即送出、回 `{ id }`、不需 flush；搭配 **Scores ingestion** 專用 key |

- Python v4→v5、JS/TS v5→v6 後 `api.scores.create` 改收 list；讀取改 `api.scores.get_many` / `getMany`。
- Idempotency：同 trace 預設可有多筆同 name score。識別鍵為 `id` + `name` + `toDate(timestamp)`（日期粒度），三者全同才覆寫。建議用穩定 key（如 `trace_id-score_name`）。**不要只送部分欄位更新**：建立後短時間內的欄位合併行為已 deprecated，每次送完整 score。
- 刪除：`DELETE /api/public/scores/{scoreId}`（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)）。

#### Scores v3 讀取 API（2026-06-10，[changelog](https://langfuse.com/changelog/2026-06-10-scores-v3-api)）

| 項目 | 內容 |
|---|---|
| Endpoint | `GET /api/public/v3/scores`；`/api/public/v2/scores` deprecated，完全遷移到 v4 的部署回 404 |
| Value | 單一 typed `value`：NUMERIC→number、BOOLEAN→boolean、CATEGORICAL/TEXT/CORRECTION→string |
| Pagination | cursor；`limit` 最大 100；最後一頁無 `meta.cursor` |
| Filters | 逗號分隔（同參數 OR、跨參數 AND）：`id, name, source, dataType, environment, configId, queueId, authorUserId, traceId, sessionId, observationId, experimentId`（取代 `datasetRunId`） |
| Value filter | `value` 精確比對（NUMERIC/BOOLEAN/CATEGORICAL）；`valueMin`/`valueMax` 限 numeric |
| 核心欄位 | `id, projectId, name, value, dataType, source, timestamp, environment, createdAt, updatedAt` |
| `fields` | `details`（`comment, configId, metadata`）、`subject`（`kind`: trace/observation/session/experiment）、`annotation`（`authorUserId, queueId`） |
| 遷移 | 不再 join traces；`userId`/`traceTags` filter 改用 Metrics API；get-by-id 改用 `id` filter；不合法組合回 400 |

- v3 只有 GET，寫入仍走 `POST /api/public/scores`（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)）。大量定期匯出建議用 blob storage export。

#### UI 標註、comments、user feedback、corrections
- **Scores via UI**：至少要有 1 個 score config；Trace/Session/Observation detail 點 `Annotate` → 選 configs → 填值與 comment（[scores-via-ui](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-ui)）。影片描述自動儲存（行銷宣稱／video caption）。
- **Comments**（獨立物件）：可留在 Traces、Observations、Sessions、Prompts；thread、Markdown、@Mentions（只限 project members，寄 email）、Reactions；作者只能刪自己的，admin 也不能在 UI 刪別人的；API `GET/POST /api/public/comments`、`GET /api/public/comments/{commentId}`，無 update/delete；「JSON Beta」view 可 inline comment，資料更新後變 detached（[comments](https://langfuse.com/docs/observability/features/comments)）。
- **User feedback**：以 score 連到 trace；後端 `getActiveTraceId()` 把 trace ID 給前端 → `LangfuseBrowserClient` 送 score → 以 `user-feedback < 1` 篩低分（[user-feedback](https://langfuse.com/docs/observability/features/user-feedback)）。
- **Corrections**：每個 trace/observation **只能一個** corrected output；UI 有 JSON/plain text mode、diff、輸入即自動存；API 以 score 建立（`dataType: "CORRECTION"`、`name: "output"`）；讀取 `GET /api/public/v3/scores?dataType=CORRECTION&fields=subject,details`。長度上限：未查證（[corrections](https://langfuse.com/docs/observability/features/corrections)）。

#### Score analytics（Beta，[score-analytics](https://langfuse.com/docs/evaluation/scores/score-analytics)）

- Numeric：10-bin histogram、10×10 heatmap、Pearson/Spearman/MAE/RMSE；Categorical / Boolean：bar、N×M / 2×2 confusion matrix、Cohen's Kappa/F1/Overall Agreement；Text 不支援。

- 一次最多比 2 個、只能同 dataType；「matched」＝掛在同一 parent object；超過 100k scores 自動抽樣；下拉命名 `name-DATATYPE-SOURCE`；trend 間隔 5m–1y，缺資料補 0。
- 2025-2026 變化：Scores table 加 **Table | Chart** 切換、Visualize panel、Pulse strip、Add to dashboard（2026-08-19，[changelog](https://langfuse.com/changelog/2026-08-19-turn-scores-into-charts)）；dashboard/monitor 支援 boolean score（true rate）（2026-07-21，[changelog](https://langfuse.com/changelog/2026-07-21-boolean-score-dashboards-monitors)）；blob export 新增 `score_provenance`（`author_user_id, config_id, queue_id, evaluator_id, evaluation_rule_id, execution_trace_id`）與 `score_metadata` field groups，預設關閉、只對之後的匯出生效（2026-10-22，[changelog](https://langfuse.com/changelog/2026-10-22-blob-storage-score-field-groups)）。

#### 方案與權限
- 每筆 score 算 1 billable unit；custom scores、human annotation、LLM-as-judge、external pipelines 全方案 Yes（[pricing](https://langfuse.com/pricing)）。
- RBAC：建立 scores 最低 `Member`；`Viewer` 唯讀；API key 權限組「Scores ingestion」只能送 score，建立後不能改（[rbac](https://langfuse.com/docs/administration/rbac)）。scores/scoreConfigs 的 scope 名稱：未查證。

### 4.8 LLM-as-a-judge 與其他 evaluators

#### 術語（[core-concepts](https://langfuse.com/docs/evaluation/core-concepts)）

| 術語 | 定義 |
|---|---|
| Evaluator | 「如何評分」：judge prompt + model + score definition + default variable mappings；或 language + `evaluate` function（code） |
| Rule | 「評哪些資料」：filters + sampling rate + 一或多個 evaluator assignments |
| Evaluation target | Live production data / Offline experiment data × scope（Trace 或 Observation） |
| Online / Offline / Batch | live traces 評分 / dataset experiment / 對已 ingest 的歷史 observations 一次性評分 |

- Methods：LLM-as-a-Judge（主觀評估規模化）、Decision-model（大量 typed verdicts）、Code（確定性檢查）、Scores via UI / Annotation Queues（人工）、Scores via API/SDK（自訂 pipeline，即 remote/custom evaluators）。

#### 設定流程（UI，[online](https://langfuse.com/docs/evaluation/get-started/online)、[llm-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge)）
1. 建 LLM connection（code evaluator 不需要）。
2. Evaluators → **New evaluator** → template 或 Start from scratch：`LLM-as-a-judge` / `Code`（Python/TS）/ `Decision model`。
3. 定義：選 model（project default 或 dedicated）→ prompt（`{{input}}`、`{{output}}`、`{{ground_truth}}`…）→ score type（Numeric / Categorical〔可 multiple matches〕/ Boolean）。
4. **Evaluate** 選 Observations 或 Traces，filter 代表性樣本。
5. Map variables（LLM）/ 讀 `ctx`（Code）/ Build the state（Decision model）。
6. Test：在 sample 上實跑看 score 與 reasoning。
7. Save：建 rule 或掛到既有 rule（**scope 建立後固定**）；或不建 rule，只供 batch evaluation 與 prompt experiments。建 rule 時顯示過去 7 天 matching volume，LLM-as-a-Judge 另顯示 estimated cost。

- 2026-08-22 重建 setup：rules 概念、side-by-side 測試、點選式 mapping、成本預估；既有 observation-level evaluators 已升級（[changelog](https://langfuse.com/changelog/2026-08-22-reusable-evaluators-and-rules)）。
- Template gallery（2026-08-24）：類別 Conversational、Topic detection、Exact matches、Coding agents；template 複製成可編輯 evaluator，不改原 template（[changelog](https://langfuse.com/changelog/2026-08-24-evaluator-template-gallery)）。已知名稱：Classify Input Topic、Detect Out-of-Scope Request、Detect User Frustration (ALL CAPS)（TS code）。完整清單、RAGAS managed templates、使用者自建共用 template：未查證。

#### Scope 與 filters

| Scope | 讀到的資料 | 觸發 |
|---|---|---|
| Observation | 該 observation 的 input/output/metadata/tool calls，**看不到** sibling/child | 每個 matching observation 各評一次 |
| Trace | trace 的 messages（按 thread 分組） | trace 停止接收 observations 後評一次；預設 **10 分鐘 inactivity**，per project 可調 |

來源：[llm-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge)、[online](https://langfuse.com/docs/evaluation/get-started/online)
- Observation-level evals 2026-02-13 上線（之前只能評整條 trace）；ingest 時比對 filter → evaluation queue → 非同步；需 Python SDK v3+ / JS v4+，trace 屬性 filter 需 `propagate_attributes()`；「dramatically faster」為行銷宣稱（[changelog](https://langfuse.com/changelog/2026-02-13-observation-level-evals)）。Trace evaluations 為 **open beta**，需 Python SDK v4+ / JS v5+（[code-evaluators](https://langfuse.com/docs/evaluation/evaluation-methods/code-evaluators)）。
- 用 observation evaluator 評整條 trace：filter **Is Root Observation**；API `{"type":"boolean","column":"isRootObservation","operator":"=","value":true}`（operators `=`、`<>`）。
- Filters：Observation scope 用 type、name、metadata、trace attributes；Trace scope 檢查每個 observation，**至少一個 observation 同時符合所有 filters** 才 match。
- Multi-thread：變數預設讀 `$[0].messages`；Threads 選項 `[0]`、`[1]`、`[*]`、`last`；nested thread 在 preview 隱藏但仍計 index。無 messages 顯示「This trace cannot be evaluated」。
- Legacy trace/dataset rules 可經 stable API 讀出並遷移後刪除（[changelog](https://langfuse.com/changelog/2026-08-27-stable-evaluator-api)）。

#### Sampling 與 delay
- Sampling rate 屬於 rule，可跨 evaluators 重用；範圍與預設值：未查證。不提供 RPM limit 或時段排程，用 filter + sampling 降量（[llm-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge)）。
- 存在「initial evaluation delay」（retry window 由此起算），UI 欄位名、預設值、observation rule 是否可設：未查證。

#### Variable mapping

| 來源 | 可 map 的資料 |
|---|---|
| Observation | input、output、metadata、tool calls（API source `tool_calls`）；prompt experiments 另 map **Expected Output**、**Experiment Item Metadata** |
| Trace | trace messages；blank evaluator 預設 `{{messages}}`；thread 以 JSONPath（`$[1].messages`） |
| Code | 無 mapping，直接讀 `ctx` |

- Default mapping 在 evaluator 上，**rule assignment 可 override**，並以 rule 匹配資料驗證（[core-concepts](https://langfuse.com/docs/evaluation/core-concepts)）。點選式 mapping 上線後「JSONPath remains available for advanced mappings」（[changelog](https://langfuse.com/changelog/2026-08-22-reusable-evaluators-and-rules)）。
- Multi-modal：map 到含 Langfuse media 的欄位時，附件（image/audio/video/PDF/text）連文字送 judge，model 不支援則 error；self-host 用 `LANGFUSE_EVALUATOR_MEDIA_*`（2026-09-01，[changelog](https://langfuse.com/changelog/2026-09-01-multi-message-prompts-and-multimodal-inputs)）。

#### Judge prompt 與輸出
- Roles：**System**（rubric，必須第一個）、**User**（任務 + mapped variables）、**Assistant**（few-shot）；multi-message 2026-09-01 上線（[changelog](https://langfuse.com/changelog/2026-09-01-multi-message-prompts-and-multimodal-inputs)）。資料只透過 `{{variables}}` 進入。
- 回傳 structured score + reasoning；**Advanced** 可填 score description / reasoning 引導。依賴 structured outputs（JSON schema），OpenAI-compatible gateway 必須支援 OpenAI 格式 tool calling（[llm-connection](https://langfuse.com/docs/administration/llm-connection)）。
- 儲存或改 model 時送一次測試請求，失敗擋下 `Model configuration not valid for evaluation.`（常見：proxy 剝掉 `response_format`、model 名或 key/base URL 錯）。
- Project default model：更新後所有使用它的 evaluators 立即改用；MCP 可 get/set/delete（2026-11-11，[changelog](https://langfuse.com/changelog/2026-11-11-default-evaluation-model-and-batch-evaluation-via-mcp)）。

#### Run on new vs historical（[core-concepts](https://langfuse.com/docs/evaluation/core-concepts)）

| 模式 | 說明 / 限制 |
|---|---|
| Online | rule 匹配 incoming data |
| Also run on past observations | save 時勾選；最多 **6 個月**、**25,000 observations**；先顯示 estimated LLM cost |
| Batch evaluation | Traces table → filter → 選 rows → **Actions → Evaluate**；LLM-as-a-Judge 需開 Langfuse v4 preview toggle；新資料需 Python SDK ≥4.7.0 / JS ≥5.4.0 或 OTEL header `x-langfuse-ingestion-version: 4`；可能重評已有分數者 |
| Experiments | observation evaluators 可用於 prompt experiments 與 SDK |

#### Execution、狀態、retry（[llm-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge)）
- 由 Langfuse **worker** 從 queue 取件 → render prompt → 經 LLM connection 呼叫 → 寫 score。Self-host concurrency `LANGFUSE_LLM_AS_JUDGE_EXECUTION_WORKER_CONCURRENCY`（預設 5）。Code evaluator 走獨立 queue + sandbox。
- 每次執行產生一條 trace（internal environment，預設隱藏）：LLM-as-a-Judge / Decision model 為 `langfuse-llm-as-a-judge`（trace 名 `Execute evaluator: <name>`，[decision-models](https://langfuse.com/docs/evaluation/evaluation-methods/decision-models)）；Code 為 `langfuse-code-eval`。metadata 含 `target_trace_id`、`target_observation_id`。

- Status：`Completed`（成功；code 需 scores 有效）、`Error`（失敗不自動 retry）、`Delayed`（僅 LLM-as-a-Judge：可 retry 的 provider error 等排程）、`Pending`（排隊）。

- Retry：初次 + 最多 4 次、120 分鐘 window，目標約 5、43、82、120 分鐘（非 exponential），±20% jitter；`429` 依 `retry-after` 暫停該 model（5 秒–5 分鐘，缺 header 60 秒）；永久性錯誤（credential、billing、`insufficient_quota`）可能 **pause evaluator**。Self-host 可調 `LANGFUSE_LLM_AS_JUDGE_QUEUE_RETRY_MAX_ATTEMPTS`、`..._MAX_AGE_SECONDS`。
- 重跑：修 provider → reactivate → 回原 traces **Actions → Evaluate**。Evaluator 被 deactivate 時經 Project Settings → Notifications 通知 Slack/webhook/admin email（2026-07-10，[changelog](https://langfuse.com/changelog/2026-07-10-project-notification-channels)）與 PagerDuty（2026-11-02，[changelog](https://langfuse.com/changelog/2026-11-02-pagerduty-integration)）。

#### Costs
- Judge 呼叫由使用者自己的 LLM connection 付費（推論）；Langfuse 是否另收執行費、execution traces 是否計入 billable units：未查證（[pricing](https://langfuse.com/pricing)）。
- 建 rule / backfill 前顯示 estimated cost；可設 cost threshold alert（單一 evaluator 或全部合計）（[core-concepts](https://langfuse.com/docs/evaluation/core-concepts)）。FAQ 概估每次 $0.01–0.10（[llm-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge)）。
- 校準：用 Score Analytics 比較 judge 與 human annotation（Kappa、confusion matrix）；「strong LLM judges 達 80–90% 與人類一致」為行銷宣稱、未附來源。

#### Code evaluators（[code-evaluators](https://langfuse.com/docs/evaluation/evaluation-methods/code-evaluators)）
- `evaluate(ctx) -> EvaluationResult`（≥1 score）。`ctx.observation.input/output/metadata/tool_calls`；`ctx.experiment.item_expected_output/item_metadata`（live 時為 None）；`ctx.trace.threads[].messages`（role: system/user/assistant/tool；parts: text/reasoning/tool-call/tool-result/file/data/custom）；`ctx.target_type` = `"trace"`/`"observation"`。

- 回傳 score 欄位：`name`、`value`、`data_type`/`dataType`（NUMERIC/CATEGORICAL/BOOLEAN/TEXT）必填；`comment`、`config_id`/`configId`（須符合 config）、`metadata` 選填。

- Runtime constraints：只有標準函式庫、無 network egress、**2 秒** runtime、source < 256 KB、result < 256 KB、dispatch payload（含 source + 變數）< 5.5 MB；TS 只允許 erasable syntax（禁 enums、namespaces、decorators、parameter properties）。需要套件或網路 → 自己跑後用 Scores API 寫入。

- Self-host 需設 dispatcher：`aws-lambda`、`external`（HTTP）、`insecure-local`（只支援 TS/JS），未設報「Code eval dispatcher is not configured」（[FAQ](https://langfuse.com/docs/evaluation/more/troubleshooting-and-faq)）。External HTTP executor 2026-11-10 上線（`LANGFUSE_CODE_EVAL_DISPATCHER=external`）（[changelog](https://langfuse.com/changelog/2026-11-10-code-evaluators-on-your-own-executor)）。Python runtime 版本：未查證。

#### Decision models（[decision-models](https://langfuse.com/docs/evaluation/evaluation-methods/decision-models)）

| Question type | Score | 限制 |
|---|---|---|
| Choice | Categorical | 2–255 unique options |
| Score | Numeric `0`..`levels-1` | levels 2–10 |
| Yes / no | Numeric `P(true)` 0–1（**非 boolean**） | 要 boolean 改用 Choice |

- 每 evaluator 1–50 題、同一次 call 回答；state：observation map input/output，trace 用單一 `messages` key；test 顯示機率分佈、confidence、cost、Raw output；API `type: "decision_model"`（2026-11-25，[changelog](https://langfuse.com/changelog/2026-11-25-decision-model-evaluators-api)）。AI Gateway 另有 decision-model guardrails（2026-11-30，[changelog](https://langfuse.com/changelog/2026-11-30-ai-gateway-decision-model-guardrails)）；與 evaluator 是否共用 question 定義：未查證。

#### Versions、reuse、API、MCP
- 一個 evaluator 可掛多 rules、一個 rule 可掛多 evaluators（2026-08-22）。更新 definition 產生新版本，active rules 自動用最新版（[llm-as-a-judge](https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge)）；舊版可 restore 成 draft、測試後存新版（2026-08-27，[changelog](https://langfuse.com/changelog/2026-08-27-restore-evaluator-versions)）。
- Stable API（2026-08-27，[changelog](https://langfuse.com/changelog/2026-08-27-stable-evaluator-api)）：`/api/public/v2/evaluators`（POST/GET）、`/{evaluatorId}`（GET/PATCH/DELETE）、`/{evaluatorId}/versions`（GET）、`/api/public/v2/evaluation-rules`（POST/GET）、`/{evaluationRuleId}`（GET/PATCH/DELETE）；stable ID、cursor pagination、結構化 error codes；unstable endpoints 須在 2026-11-16 前遷移。Evaluator `type`：`llm_as_judge`、`code`、`decision_model`。
- MCP（2026-06-10）：`listEvaluators, getEvaluator, createEvaluator, listEvaluationRules, getEvaluationRule, createEvaluationRule, updateEvaluationRule, deleteEvaluationRule`；active rules 建立前 test-run（[changelog](https://langfuse.com/changelog/2026-06-10-evaluators-via-mcp)）。2026-11-11 加 `runBatchEvaluation` 與 default model tools。

#### Alerts from evaluators（[alerts](https://langfuse.com/docs/observability/features/alerts)）
- Data source 含 `Scores (numeric/categorical/boolean)`；operators `> ≥ < ≤ = ≠`；Alert（必填）/ Warning threshold；Window；no-data 處理 5 種；Renotify 1–10,080 分鐘；Severity `UNKNOWN, OK, WARNING, ALERT, NO_DATA, PAUSED`；channels Slack、PagerDuty、Webhook（HMAC，`type: "monitor-alert"`）、GitHub Actions；連續 5 次 delivery failure 停用。
- Evaluator 頁 **Add alert** 預填 metric：Numeric/Boolean 1 天平均、Categorical 1 天 count；code evaluator 取第一個非 text score（[core-concepts](https://langfuse.com/docs/evaluation/core-concepts)）。方案上限 alerts：Hobby 2 / Core 20 / Pro 50 / Enterprise 100（[pricing](https://langfuse.com/pricing)）。
- 方案：LLM-as-judge 全方案 Yes（[pricing](https://langfuse.com/pricing)）；code evaluators 全方案與 self-host 皆 Available；decision-model 方案限制、evaluator/rule 數量上限、backfill 上限是否分方案：未查證。

### 4.9 Annotation queues

#### 定位與流程（[annotation-queues](https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues)）
- 讓 domain expert 對 traces、observations、sessions 加 score 與 comment；可填 corrected output（[corrections](https://langfuse.com/docs/observability/features/corrections)）；用 Score Analytics 對齊 judge（例 `quality-CATEGORICAL-ANNOTATION` 對 `quality-CATEGORICAL-EVAL`）。
- 流程：
  1. `New Queue`：選 Score Configs（**必填**，至少一個）、`Queue name`、`Description`（選填）、指派 users（選填）。
  2. 加入：列表勾選 → Actions → `Add to queue`；或 detail 頁 `Annotate` dropdown。
  3. 處理：每個 item 是一個 task，填各維度後 `Complete + next`（也寫作 **Mark Completed**）。
- 標註畫面只顯示 queue 綁定的 configs；產生的 score 帶 `source=ANNOTATION`，v3 可依 `queueId`、`authorUserId` 篩選（[v3 changelog](https://langfuse.com/changelog/2026-06-10-scores-v3-api)）。建立後能否改綁定 configs：未查證（OpenAPI 無 queue update endpoint）。

#### 鍵盤

- `→`/`←` 下一個/上一個 item（不 complete 即等同跳過）；`↑`/`↓` 在 score fields 間移動（繞回）；`1`–`9` 選第 N 個選項；`Enter` 確認或開 dropdown；`Esc` 離開 text field；`Cmd`/`Ctrl`+`Enter` complete 並下一筆；`?` cheatsheet。
- text field 輸入中或 dialog/dropdown 開啟時停用。docs 沒有明確 skip 按鈕；item 狀態 enum 只有 `PENDING`、`COMPLETED`（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)）。

#### User assignment（2025-08-06，[changelog](https://langfuse.com/changelog/2025-08-07-annotation-queue-assignments)）
- 可指派多位成員；被指派的 queue 在列表置頂高亮；**只是 highlight，不限制他人存取**；只接受有效 project members。「支援上千使用者的大型組織」為行銷宣稱。
- OpenAPI item 上無 assignee 欄位 → 指派是 queue 層級（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)）。多人各自標同一 item：未查證。

#### Queue API（[OpenAPI](https://cloud.langfuse.com/generated/api/openapi.yml)；首批 2025-03-13，[changelog](https://langfuse.com/changelog/2025-03-13-public-api-annotation-queues)）

| Method + path | 用途 / body |
|---|---|
| GET `/api/public/annotation-queues` | 列 queues（分頁） |
| POST `/api/public/annotation-queues` | 建 queue：`name`(必)、`description`、`scoreConfigIds`(必, array) |
| GET `/api/public/annotation-queues/{queueId}` | 取 queue（無 update/delete） |
| GET `.../{queueId}/items` | 列 items，可依 `status` 過濾 |
| POST `.../{queueId}/items` | `objectId`(必)、`objectType`(必: `TRACE`/`OBSERVATION`/`SESSION`)、`status`（預設 `PENDING`） |
| GET / PATCH / DELETE `.../{queueId}/items/{itemId}` | PATCH body 只有 `status` |
| POST / DELETE `.../{queueId}/assignments` | body `{ userId }`；回 `userId, queueId, projectId` |

- Schema：`AnnotationQueue` = `id, name, description, scoreConfigIds[], createdAt, updatedAt`；`AnnotationQueueItem` = `id, queueId, objectId, objectType, status, completedAt(nullable), createdAt, updatedAt`。
- docs 定位 API 可當自建標註 UI 的 backend（[annotation-queues](https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues)）。

#### Compare view 標註與權限
- 2025-11-06 起 experiment compare view 點 cell 開 annotation side panel，可打分與留 comment，optimistic UI、summary 即時更新（行銷宣稱）；依 changelog 推斷不經 queue（[changelog](https://langfuse.com/changelog/2025-10-23-annotate-from-compare-view)）。2026-10-19 起可鍵盤逐筆加 human score / corrected output / comment（[changelog](https://langfuse.com/changelog/2026-10-19-experiments)）。
- RBAC：create scores 最低 `Member`；queue 管理 scope 名稱：未查證；project-level roles（只開放單一 project 給外部標註者）Pro 需 Teams add-on、Enterprise 可用、self-host 需 EE（[rbac](https://langfuse.com/docs/administration/rbac)）。
- 方案（[pricing](https://langfuse.com/pricing)）：

- Queues：Hobby 1 / Core 3 / Pro Unlimited / Enterprise Yes；Users：Hobby 2，其餘 Unlimited；月費 Free / $29 / $199 / $2,499。

### 4.10 Datasets 與 experiments

#### 概念
- Dataset 是 data（持續策展的測試案例），experiment 是 execution（某次執行的不可變、可比較快照）（[experiments rebuild](https://langfuse.com/changelog/2026-04-13-experiments-rebuild)）。DatasetRun 即 Experiment run（[data-model](https://langfuse.com/docs/evaluation/experiments/data-model)）。
- Langfuse v4 + 目前 SDK 下，本地資料的 experiment 出現在 Experiments 頁，不需 hosted dataset（[data-model](https://langfuse.com/docs/evaluation/experiments/data-model)）。

#### Dataset / DatasetItem 欄位（[data-model](https://langfuse.com/docs/evaluation/experiments/data-model)）

| Dataset | Type | Req | 說明 |
|---|---|---|---|
| `id` / `name` | string | Yes | name 在 project 內唯一 |
| `description` / `metadata` | string / object | No | |
| `remoteExperimentUrl` / `remoteExperimentPayload` | string / object | No | 觸發 experiment 的 webhook 與 payload |

| DatasetItem | Type | Req | 說明 |
|---|---|---|---|
| `id` | string | Yes | 依 id upsert；project 層級唯一，不可跨 dataset 重用 |
| `datasetId` | string | Yes | |
| `input` / `expectedOutput` / `metadata` | object | No | |
| `mediaReferences` | object[] | No | 解析出的 media（`field`、`referenceString`、`jsonPath`、`media{mediaId, contentType, contentLength, url, urlExpiry}`；url 為會過期的 signed URL） |
| `sourceTraceId` / `sourceObservationId` | string | No | 來源連結 |
| `status` | enum | No | `ACTIVE`（預設）/ `ARCHIVED`；archived 不進後續 runs |

- SDK：Python `create_dataset(name, description, metadata, input_schema, expected_output_schema)`、`create_dataset_item(dataset_name, input, expected_output, metadata, source_trace_id, source_observation_id, id, status)`；JS `langfuse.api.datasets.create({...})`、`langfuse.dataset.createItem({...})`（[datasets](https://langfuse.com/docs/evaluation/experiments/datasets)）。

#### Dataset 功能（[datasets](https://langfuse.com/docs/evaluation/experiments/datasets)）

| 功能 | 規格 |
|---|---|
| Schema enforcement | 對 `input` / `expectedOutput` 設 JSON Schema；invalid item 拒絕並回詳細錯誤；batch add 時 partial success；schema 變更**不**產生新版本 |
| Versioning | item 的 add/update/delete/archive 皆產生新版本，以 timestamp 識別；GET 預設 latest；`version` 參數回該時點的 items；只版本化 items |
| 取版本 | Python `get_dataset(name, version=<tz-aware datetime>)`；JS `dataset.get(name, { version: <ISO> })`；UI Items tab 的 Version view；Run Experiment 的 Dataset Version 下拉 |
| Folders | 名稱含 `/` 成虛擬 folder（`evaluation/qa-dataset`）；API path 需 `encodeURIComponent`；2025-11-08 上線（[changelog](https://langfuse.com/changelog/2025-10-27-dataset-folders)） |
| Multi-modal | image/audio/video/document，`LangfuseMedia` 上傳；Python ≥4.10.0、`@langfuse/client` ≥5.6.0；**UI experiments 不支援 media items**；CSV 只支援 text/JSON |
| 建立 items | SDK、UI New item、CSV upload（欄位拖拉 mapping）、從 trace/observation「Add to → Dataset」（input 預填、output 作 expected output）、synthetic |
| Batch add | Observations table → filter → 勾選 → Actions → Add to dataset → field mapping（原樣、JSON path、組合 object）→ Preview；背景執行、partial success、進度在 Settings → Batch Actions（2025-12-11，[changelog](https://langfuse.com/changelog/2025-12-11-batch-add-observations-to-dataset)） |

- 管理：刪除 items/runs（永久，2025-03-04，[changelog](https://langfuse.com/changelog/2025-03-04-dataset-deletion-of-items-and-runs)）；duplicate / add to many datasets（2025-03-04，[changelog](https://langfuse.com/changelog/2025-03-04-dataset-items-duplicate-and-add-to-many)）；full-text search inputs/expected outputs/metadata（2025-08-25，語法未查證，[changelog](https://langfuse.com/changelog/2025-08-25-full-text-search-for-dataset-items)）；匯出 CSV/JSON（2025-06-23，[changelog](https://langfuse.com/changelog/2025-06-23-exports-datasets-audit-logs)）。

#### Experiment 資料模型（[data-model](https://langfuse.com/docs/evaluation/experiments/data-model)）
- DatasetRun：`id`、`name`、`description`、`metadata`、`datasetId`（皆 Yes，除 description/metadata）。SDK runner 把 metadata 傳播到 child observations，description 只設在 root 不傳播。
- DatasetRunItem：`id`、`datasetRunId`、`datasetItemId`、`traceId`（必）、`observationId`（選，舊 SDK 相容）。
- 每個 item 產生一個 RunItem + 一個 Trace；**不支援 repetitions**（issue #5855）；**沒有建立 run 的 public REST endpoint**，只能經 SDK/UI/OTEL；舊 `POST /api/public/dataset-run-items` deprecated。
- Experiments API（2026-07-07，唯讀）：`GET /api/public/experiments`、`GET /api/public/experiment-items`，cursor pagination，`fields=core,scores` / `io,scores`；MCP `listExperiments`、`listExperimentItems`（[changelog](https://langfuse.com/changelog/2026-07-07-experiments-public-api-and-mcp)）。

#### SDK experiment runner（[experiments-via-sdk](https://langfuse.com/docs/evaluation/experiments/experiments-via-sdk)）

| Python | JS/TS | 說明 |
|---|---|---|
| `langfuse.run_experiment(...)` / `dataset.run_experiment(...)` | `langfuse.experiment.run({...})` / `dataset.runExperiment({...})` | 任意資料 / hosted dataset |
| `name` / `run_name` / `description` | `name` / `runName` / `description` | run_name 即 dataset run name |
| `data` | `data` | 本地 list 或 dataset items |
| `task` | `task` | Python `def task(*, item, **kwargs)` |
| `evaluators` | `evaluators` | `f(*, input, output, expected_output, metadata, **kwargs)` → `Evaluation(name, value, comment)` |
| `run_evaluators` | `runEvaluators` | `f(*, item_results, **kwargs)` |
| `max_concurrency` | `maxConcurrency` | 預設值未查證 |
| `metadata` | `metadata` | 附加到所有 traces |

- 自動處理 concurrency、tracing、item/run evaluation、error isolation；task/evaluator 可 async；`result.format()` 輸出摘要。AutoEvals：`create_evaluator_from_autoevals` / `createEvaluatorFromAutoevals`。SDK evaluator 在自己的 process 執行。
- JS 需設好 OpenTelemetry 並 `otelSdk.shutdown()`；Python 結尾 `langfuse.flush()`。Python v4→v5、JS v5→v6 移除 dataset run helpers（含 JS `item.link()`）。
- Webhook 觸發：Dataset → Run experiment → via Webhook → URL + 預設 config，可選 HMAC `x-langfuse-signature`；endpoint 應快速回 2xx 並非同步執行。

#### Experiments via UI 與 OTEL
- UI（[experiments-via-ui](https://langfuse.com/docs/evaluation/experiments/experiments-via-ui)）：prompt variables 須對應 item input JSON keys（`{{question}}` ↔ `"question"`），chat placeholder 可對應 item key；需 LLM connection；可選 structured output 與 evaluator（target experiments 並 filter 該 dataset）；只能從 dataset 詳細頁啟動。
- OTEL（[experiments-via-opentelemetry](https://langfuse.com/docs/evaluation/experiments/experiments-via-opentelemetry)）：在 spans 加 experiment/item attributes，Langfuse 合成 run；屬性名未查證。

#### CI/CD（[experiments-ci-cd](https://langfuse.com/docs/evaluation/experiments/experiments-ci-cd)）
- `langfuse/experiment-action`；需 Python SDK v4.6.0+ / JS v5.3.0+；script 定義 `experiment(context)`，`context.run_experiment` 低於門檻 raise `RegressionError`；RunnerContext 加 commit SHA、branch、job URL、actor metadata。
- Inputs：`langfuse_public_key`、`langfuse_secret_key`、`experiment_path`（必）、`langfuse_base_url`、`dataset_name`、`dataset_version`、`experiment_metadata`、`should_fail_on_regression`／`should_fail_on_script_error`／`should_comment_on_pr`（預設 true）、`python_sdk_version`、`js_sdk_version`、`should_skip_sdk_installation`、`github_token`；Outputs `result_json`、`failed`。
- Release policy：missing cases、duplicate IDs、task failure、evaluator 缺失皆判 fail；approved baseline 存 repo，不可自動以最新 run 取代；compare UI 選 baseline **不**設定 CI gate（[compare](https://langfuse.com/docs/evaluation/experiments/compare-experiments)）。

#### Compare UI 與 2026 rebuild
- **Experiments rebuild**（2026-04-13）：experiments 成為與 Datasets 並列的頂層功能，可不連 dataset，資料來源為 dataset items、production traces 或 SDK 本地資料；需 Langfuse v4；「faster, cleaner UI」為行銷宣稱（[changelog](https://langfuse.com/changelog/2026-04-13-experiments-rebuild)）。
- Baseline（2025-11-06）：matched rows 以穩定識別對齊 item；score/cost/latency delta；filter 例 `Cost Delta > 10%`（[changelog](https://langfuse.com/changelog/2025-11-06-compare-view-baseline-support)）。2026-10-19 加 per-metric charts、對 baseline 的 summary statistics、layout（[changelog](https://langfuse.com/changelog/2026-10-19-experiments)）。
- 跨資料來源比較需自行確認 cases 相同，missing case 不等於 pass；Viewer 可看、Member 可加 scores/comments（[compare](https://langfuse.com/docs/evaluation/experiments/compare-experiments)）。
- 方案：Datasets、Experiments via SDK/UI 全方案 Yes；Datasets API rate limit Hobby 100 / Core 200 / Pro 1,000 req/min / Enterprise custom（[pricing](https://langfuse.com/pricing)）。Dataset/item 數量與大小上限：未查證。

### 4.11 Prompt management

#### 定位與 prompt 物件
- 集中儲存、版本化、取用 prompt；SDK client-side cache 使讀取「as fast as reading from memory」（docs 原文，帶行銷語氣）（[overview](https://langfuse.com/docs/prompt-management/overview)）。2026 起 docs 統稱「Prompt and Skill Management」（[overview](https://langfuse.com/docs/prompt-and-skill-management/overview)）。

| 欄位 | 說明 | 來源 |
|---|---|---|
| `name` | 同名再建立＝新 version；含 `/` 成虛擬 folder（Python ≥3.0.2） | [get-started](https://langfuse.com/docs/prompt-management/get-started)、[folders](https://langfuse.com/docs/prompt-management/features/folders) |
| `type` | `text`（單一字串）/ `chat`（`[{role, content}]`，system/user/assistant）；**建立後不可改**；SDK 預設 `text` | [concepts](https://langfuse.com/docs/prompt-and-skill-management/concepts) |
| `prompt` | string 或 messages 陣列 | 同上 |
| `version` | 自動遞增 1,2,3…，不可變 | [version-control](https://langfuse.com/docs/prompt-management/features/prompt-version-control) |
| `labels` | 指向版本的 pointer | 同上 |
| `tags` | 跨版本分組，用於列表過濾 | [concepts](https://langfuse.com/docs/prompt-and-skill-management/concepts) |
| `config` | 選填任意 JSON，隨版本化（`model`、`temperature`、`response_format`、`tools`…）；Langfuse **不會**自動套用 | [config](https://langfuse.com/docs/prompt-management/features/config) |
| `commitMessage` | 出現在 webhook payload | [webhooks](https://langfuse.com/docs/prompt-management/features/webhooks-slack-integrations) |

- API：`POST /api/public/v2/prompts` 建立；`GET /api/public/v2/prompts/{name}?label=` 或 `?version=`；`GET /api/public/v2/prompts`（可 `?label=staging`）回每個 prompt 的 `labels`。

#### Labels 與 resolution（[version-control](https://langfuse.com/docs/prompt-management/features/prompt-version-control)）
- `production`：預設；`latest`：自動指向最新版本；自訂 label 如 `staging`、`tenant-1`、`prod-a`。UI 建立時預設勾「Set the production label」，v1 同時帶 `production` 與 `latest`。設定：Python `create_prompt(labels=)`、`update_prompt(name, version, new_labels=)`；JS `prompt.update({name, version, newLabels})`。

| 傳入 | 回傳 |
|---|---|
| 無 label 無 version | `production` 版本；無則 404 |
| `label=staging` | 帶該 label 的版本；無則 404，**不 fallback** |
| `version=3` | 第 3 版 |
| label + version | 400（互斥） |

- Rollback＝把 `production` 移回舊版；Prompt Diffs 同時比 content 與 config；prompt 以 project 為範圍。

#### Protected labels

- 方案：Hobby / Core Not Available；Pro 需 Teams Add-on（$300/month）；Enterprise Available；Self Hosted 需 Enterprise Edition。
- admin/owner 在 Project Settings →「Protected Labels」設定；`viewer`/`member` 不能改或刪 protected label，因此也不能刪該 prompt；admin/owner 仍可（[version-control](https://langfuse.com/docs/prompt-management/features/prompt-version-control)、[pricing](https://langfuse.com/pricing)）。RBAC：看 prompt 需 `Viewer`（`prompts:read`），建立需 `Member`；scope 名稱未查證（[rbac](https://langfuse.com/docs/administration/rbac)）。

#### Cache 行為（[caching](https://langfuse.com/docs/prompt-management/features/caching)）

| 情境 | 行為 |
|---|---|
| 位置 | SDK client-side 記憶體；API 端 Redis cache，Redis 掛時 DB 備援 |
| 預設 TTL | **60 秒**；自訂 `cache_ttl_seconds` / `cacheTtlSeconds` |
| Fresh hit | 立即回傳，無網路請求 |
| Stale | 立即回傳 stale，**背景 revalidate** |
| Miss | 打 API |
| TTL=0 | 每次打 API；建議非 production，常配 `label="latest"` |
| 首次 fetch（Cloud、無 cache、1000 次） | mean 0.039s、p50 0.037s、p99 0.069s、max 0.41s |

- 只有「無 fresh/stale cache」**且**「retry 後網路仍失敗」才丟 exception；guaranteed availability：啟動時 pre-fetch，或傳 `fallback`（text 給字串、chat 給 messages）。用 fallback 時**不建立** prompt↔trace link（[guaranteed-availability](https://langfuse.com/docs/prompt-management/features/guaranteed-availability)、[link-to-traces](https://langfuse.com/docs/prompt-management/features/link-to-traces)）。retry/timeout 參數名：未查證。Prompt fetching 全方案 Unlimited（[pricing](https://langfuse.com/pricing)）。

#### 動態內容

| 機制 | 規格 | 來源 |
|---|---|---|
| Variables | `{{variable}}`，text 與 chat 任一 message；`.compile(**kwargs)`；完整 mustache（sections/loops/partials）未查證 | [variables](https://langfuse.com/docs/prompt-management/features/variables) |
| Prompt references | 只能引用 text prompt：`@@@langfusePrompt:name=X\|version=1@@@` 或 `\|label=production@@@`；base 更新時自動反映；版本頁有 Resolved prompt | [composability](https://langfuse.com/docs/prompt-management/features/composability) |
| Message placeholders | 只限 chat；`compile(variables, placeholders)`，不驗證 message 格式；Python ≥3.1.0、JS ≥3.38.0 | [message-placeholders](https://langfuse.com/docs/prompt-management/features/message-placeholders) |

- LangChain：`get_langchain_prompt()` 把 `{{x}}` 轉 `{x}`，2025-06-27 起自動 escape JSON 大括號（[changelog](https://langfuse.com/changelog/2025-06-27-improved-json-handling-langchain-prompts)）。

#### Trace linking 與 A/B（[link-to-traces](https://langfuse.com/docs/prompt-management/features/link-to-traces)、[a-b-testing](https://langfuse.com/docs/prompt-management/features/a-b-testing)）
- Python 在 generation 傳 `prompt=`；`propagate_attributes(prompt=prompt)`（SDK 4.14.0+，只連 generation，generation 自設者優先）；JS `updateActiveObservation`/`startObservation`；OpenAI 整合 `langfuse_prompt` / `langfusePrompt`；LangChain 放 PromptTemplate metadata；Vercel AI SDK `metadata: { langfusePrompt: prompt.toJSON() }`。
- 每版本 metrics：median latency、input/output tokens、cost、generation count、median score、first/last timestamp。
- A/B：用 label（`prod-a`/`prod-b`），應用自己隨機選；**無內建流量分配**。

#### Automations（[webhooks](https://langfuse.com/docs/prompt-management/features/webhooks-slack-integrations)、[github](https://langfuse.com/docs/prompt-management/features/github-integration)）
- 事件（`prompt-version`）：`created`、`updated`（labels/tags 變動，**發兩個事件**：得到與失去者各一）、`deleted`；可限定特定 prompt。Actions：Webhook、Slack、PagerDuty、GitHub Repository Dispatch。
- Webhook：HTTPS POST；headers `Content-Type: application/json`、`User-Agent: Langfuse/1.0`、`x-langfuse-signature: t=<ts>,v1=<sig>`（HMAC SHA-256）；payload `id, timestamp, type, apiVersion: "v1", action, prompt{id, name, version, projectId, labels[], prompt, type, config, commitMessage, tags[], createdAt, updatedAt}`；須回 2xx，exponential back-off retry，handler 要 idempotent。
- GitHub：event type `langfuse-prompt-update`；單向同步（Git→Langfuse 由 CI 呼叫 POST）。建立 automations 需 `Admin`（`automations:CUD`）（[rbac](https://langfuse.com/docs/administration/rbac)）。

#### Agentic access 與 2025-2026 變化
- MCP（`https://cloud.langfuse.com/api/public/mcp`，streamableHttp，Basic Auth）prompt tools：`getPrompt, getPromptUnresolved, listPrompts, createTextPrompt, createChatPrompt, updatePromptLabels`（2026-05-29，[changelog](https://langfuse.com/changelog/2026-05-29-mcp-update)）；兩個 get 的確切差異未查證。Agent Skill `npx skills add langfuse/skills --skill "langfuse"`；「significantly better results」為行銷宣稱（[agent-skill](https://langfuse.com/docs/api-and-data-platform/features/agent-skill)）。n8n community node `@langfuse/n8n-nodes-langfuse`（[n8n](https://langfuse.com/docs/prompt-management/features/n8n-node)）。
- Full-text search 內容（2025-07-22，[changelog](https://langfuse.com/changelog/2025-07-22-full-text-search-for-prompts)）；Bulk import/export JSON，匯入一律建新版本並省略 `latest`/`production`（2026-08-06，JSON schema 未查證，[changelog](https://langfuse.com/changelog/2026-08-06-bulk-import-export-prompts)）。
- 2026-09-01 的 multi-message／multimodal 屬 evaluator 功能，非 prompt management；chat prompt 是否支援 image parts：未查證。

#### Skill management（2026-11-03，[overview](https://langfuse.com/docs/skill-management/overview)、[changelog](https://langfuse.com/changelog/2026-11-03-skill-management)）
- 全方案 Available；self-host v4.73.0+。Skill＝`SKILL.md`（frontmatter 必填 `name`、`description`）+ 輔助檔；版本以整組檔案為單位；SDK **不** cache skill（[concepts](https://langfuse.com/docs/prompt-and-skill-management/concepts)）。

- Limits：每版 ≤200 files、≤1,000,000 UTF-8 bytes；path 為相對 POSIX、≤512 字元、無 `.`/`..`/backslash；只支援文字副檔名；name 1–64（小寫、數字、單一 hyphen）；description 1–1024；tags ≤50（各 1–100）；ZIP ≤3 MiB；content fetch 每 request 1–50 hashes、≤10,000,000 bytes。

- API：`POST /api/public/skills`（完整 `files[{path, content}]` 或 `sha256Hash`、`commitMessage`，自動加 `latest`）；`PATCH /api/public/skills/{name}/versions/{v}` `{"labels":[...]}` 取代該版本 labels；`GET /api/public/skills/{name}?label=&includeContent=true`；label resolution 同 prompt（[get-started](https://langfuse.com/docs/skill-management/get-started)）。Tracing attribute `langfuse.observation.skills_available`（[tracing](https://langfuse.com/docs/skill-management/tracing)）。

### 4.12 Playground

#### 功能（[playground](https://langfuse.com/docs/prompt-management/features/playground)）

| 功能 | 說明 |
|---|---|
| Side-by-side | 「New split window」、「Run All」、「Remove window」；每個 variant 獨立 LLM settings、variables、tools、placeholders |
| 開啟入口 | Prompt 版本 →「Playground」；trace 的 generation →「Add to」→「Playground」（帶入 messages 與 model settings） |
| Save as prompt | 「Save as new prompt」，可勾「Set the production label」 |
| Tool calling | JSON schema 定義 tool、mock tool response、存到 project |
| Structured output | JSON schema 強制格式、存到 project；可從 OpenAI structured-output generation 跳入 |
| Variables / placeholders | 支援（[message-placeholders](https://langfuse.com/docs/prompt-management/features/message-placeholders)） |
| Model 參數 | `temperature`、`top_p`、`max_tokens`；Additional Options 填 provider options JSON（`reasoning_effort`、`service_tier`、`thinkingLevel`/`thinkingBudget`）（[llm-connection](https://langfuse.com/docs/administration/llm-connection)） |

- 限制：tool-type observation 只有 OpenAI ChatML 格式能開進 playground。全方案 Yes（[pricing](https://langfuse.com/pricing)）。視窗數上限、是否計費、session 能否保存/分享：未查證。

#### LLM connections（Playground / LLM-as-a-Judge / Topics 共用，[llm-connection](https://langfuse.com/docs/administration/llm-connection)）

| 項目 | 規格 |
|---|---|
| 層級 | Organization（所有 project 繼承）與 Project；同名 project connection 覆蓋 org（須同 adapter）；不影響 trace 成本計算 |
| API | `GET/PUT /api/public/llm-connections`、`DELETE /api/public/llm-connections/{id}`；org 版 `/api/public/organizations/llm-connections` 限 Enterprise / self-host EE |
| Providers | OpenAI、Azure OpenAI、Anthropic、Google AI Studio、Google Vertex AI、Amazon Bedrock、TypeSafe；Mistral 等走 OpenAI adapter；LiteLLM/OpenRouter/Portkey 用 OpenAI adapter + Base URL + custom models |
| 選項 | Use Responses API 開關；Enable default models；Custom models |
| Bedrock | access keys / API key / IAM role（IAM 限 Enterprise/EE、只能 UI、self-host 需 `LANGFUSE_CROSS_ACCOUNT_ROLE_ARN`）；需 `bedrock:InvokeModel`、`bedrock:InvokeModelWithResponseStream` |
| SSRF | 擋私有/loopback/link-local、`localhost`、`*.internal`、`host.docker.internal`（「Blocked IP address detected」）；Cloud 強制 `https://`；self-host 用 `LANGFUSE_LLM_CONNECTION_WHITELISTED_HOST` / `_WHITELISTED_IPS` / `_WHITELISTED_IP_SEGMENTS` / `_ALLOWED_HOSTS` |
| RBAC | project `Admin`（`llmApiKeys:create`）；org 層級需 org `Admin`（[rbac](https://langfuse.com/docs/administration/rbac)） |

### 4.13 Public API、MCP、CLI、匯出

#### API 的三個層級
- **Project-level**：用 project 的 API key 存取。
- **Organization-level**：處理 projects、memberships、SCIM。
- **Instance Management**：只有 self-host 有。
- 來源：[public API](https://langfuse.com/docs/api-and-data-platform/features/public-api)。

#### Spec、Auth 與 base URL
- OpenAPI spec：`https://cloud.langfuse.com/generated/api/openapi.yml`。2026-12-06 下載的版本是 `info.version='4'`，共 80 個 paths。
- self-host v4.36.0 以上，每個 instance 自帶 `/api/openapi.yaml` 與 `/api/docs`。來源：[changelog 2026-09-01](https://langfuse.com/changelog/2026-09-01-self-hosted-api-reference)。
- Auth 只有 HTTP Basic：帳號放 `pk-lf-…`，密碼放 `sk-lf-…`。API key 綁 project，可以設到期日（[2026-10-07](https://langfuse.com/changelog/2026-10-07-api-key-expirations)），也可以限制權限（[2026-10-16](https://langfuse.com/changelog/2026-10-16-project-api-key-permissions)）。
- 各區域 base URL：EU `cloud.langfuse.com`、US `us.cloud.langfuse.com`、JP `jp.cloud.langfuse.com`、HIPAA `hipaa.cloud.langfuse.com`。

#### Endpoint 群組
依 OpenAPI tags 整理，路徑都相對於 `/api/public`。

| 群組 | Endpoints |
|---|---|
| Opentelemetry | `POST /otel/v1/traces`（唯一的 trace ingestion） |
| Observations | `GET /v2/observations`（cursor 分頁，limit 最大 1,000；`fields` 參數可選 field groups） |
| Metrics | `GET /v2/metrics`（views：`observations`、`scores-numeric`、`scores-categorical`、`scores-boolean`、`billable-units`；**沒有 `traces` view**） |
| Scores | `POST /scores`、`DELETE /scores/{id}`、`GET /v3/scores` |
| ScoreConfigs | `/score-configs`（create / get / list / update，沒有 delete） |
| Trace | 只有 `DELETE /traces/{id}` 與 `DELETE /traces`（批次刪除，最多 1,000 個） |
| Datasets / DatasetItems | `/v2/datasets`、`/dataset-items` |
| Experiments | `GET /experiments`、`GET /experiment-items` |
| Evaluators / EvaluationRules | `/v2/evaluators`（含 versions）、`/v2/evaluation-rules` |
| Prompts | `/v2/prompts`、`GET /v3/prompts`、`PATCH /v2/prompts/{name}/versions/{v}`（改 labels） |
| Skills | `/skills`（7 個） |
| AnnotationQueues | 10 個（queues、items、assignments） |
| Comments / Media | `/comments`、`/media` |
| Models / OrganizationModels | 自訂 model 價格（project 層與 org 層） |
| LlmConnections | project 層與 org 層 |
| BlobStorageIntegrations | `/integrations/blob-storage` |
| Projects / Organizations / Scim | 需要 org key；SCIM 有 Users 與 Groups |
| Unstable | `/unstable/dashboards`、`/unstable/dashboard-widgets`、`/unstable/topic-*`、`/unstable/organizations/billable-units` |

來源：[OpenAPI spec](https://cloud.langfuse.com/generated/api/openapi.yml)、[public API](https://langfuse.com/docs/api-and-data-platform/features/public-api)、[metrics API](https://langfuse.com/docs/metrics/features/metrics-api)。

#### Rate limits（Cloud，per-org 固定窗口，超過回 429 並帶 `Retry-After`）

| Bucket | Hobby | Core | Pro / Enterprise |
|---|---|---|---|
| Tracing（`/otel`、`/ingestion`） | 1,000 / min | 4,000 / min | 20,000 / min |
| Metrics API v2 | 100 / day | 100 / hour | 500 / hour |
| Datasets | 100 / min | 200 / min | 1,000 / min |
| General（含 Observations v2、MCP） | 30 / min | 100 / min | 1,000 / min |

- request 與 response 各有 5 MB 上限。self-host 沒有強制限制。
- 來源：[api-limits](https://langfuse.com/faq/all/api-limits)。

#### MCP server
- 位置 `{host}/api/public/mcp`，transport 是 streamable HTTP，auth 用 Basic，架構 stateless，一把 key 只對一個 project。
- 讀寫工具預設全開，涵蓋 evaluators、scores、datasets / experiments、annotation queues、prompts、observations、metrics。
- 時間線：
  - [2025-11-20](https://langfuse.com/changelog/2025-11-20-native-mcp-server) 首發
  - [2026-05-29](https://langfuse.com/changelog/2026-05-29-mcp-update) 補上 observations / metrics
  - [2026-06-10](https://langfuse.com/changelog/2026-06-10-evaluators-via-mcp) 可管理 evaluators
  - [2026-11-26](https://langfuse.com/changelog/2026-11-26-mcp-bundled-skills) 透過 MCP 提供 skills
  - [2026-12-02](https://langfuse.com/changelog/2026-12-02-mcp-apps-widgets) MCP Apps widgets
- 來源：[MCP server](https://langfuse.com/docs/api-and-data-platform/features/mcp-server)。

#### CLI
- 套件是 `@langfuse/cli`，用法 `npx @langfuse/cli api <resource> <action>`，由 OpenAPI 產生，所以涵蓋所有 endpoint。
- 時間線：2026-02-17 首發，[2026-08-21](https://langfuse.com/changelog/2026-08-21-langfuse-cli-v1) 1.0。
- 來源：[CLI](https://langfuse.com/docs/api-and-data-platform/features/cli)。

#### 匯出
- **UI 匯出**：CSV / JSON。
- **排程匯出到 Blob**：
  - 目的地：S3、GCS、Azure。
  - 頻率：每 20 分鐘、每小時、每天、每週。
  - 格式：Parquet、CSV、JSON、JSONL。
  - 方案：Cloud 要 Pro + Teams；self-host 的 OSS 版就有。
  - 來源：[export to blob](https://langfuse.com/docs/api-and-data-platform/features/export-to-blob-storage)。
- **PostHog / Mixpanel 整合**：所有方案都有。

#### langfuse-lite
- 單一 process 加一個 SQLite 檔，不需要 Docker，給本機開發和 coding agent sandbox 用（`npx -y langfuse-lite serve`）。
- 來源：[langfuse-lite](https://langfuse.com/docs/langfuse-lite)。
- 這個形態與 gatelane 的 D1（SQLite）實作很接近。

### 4.14 RBAC、Organization、Project

#### 模型
- User 在 Organization 有一個 role，可以在 project 層另外指定 role 覆寫。
- 一個 Org 底下有多個 Project；API key 綁 Project。
- 來源：[RBAC](https://langfuse.com/docs/administration/rbac)。

#### Roles
- `Owner`、`Admin`、`Member`、`Viewer`、`None`。
- 新增 org 層專用的 `AI Gateway` role：只能呼叫 gateway、管理自己的 key、看自己的用量。
- 使用者只能指派不高於自己的 role。
- 重要 scope 舉例：
  - Member：`alerts:CUD`、`batchExports:create`
  - Admin：`automations:CUD`、`apiKeys:CUD`、`traces:delete`

#### 各治理功能的方案

| 功能 | Cloud | Self-host |
|---|---|---|
| Org-level RBAC | 所有方案 | OSS 就有 |
| Project-level roles | Pro + Teams add-on | EE |
| Enterprise SSO（Okta 等）、SSO enforcement | Pro + Teams | OSS 就有 |
| SCIM / Org API | Enterprise | EE |
| Audit logs | Enterprise | EE |

- SCIM Groups：[2026-12-02](https://langfuse.com/changelog/2026-12-02-scim-groups)。
- Read-access audit logs：[2026-11-17](https://langfuse.com/changelog/2026-11-17-read-access-audit-logs)。
- 來源：[SSO](https://langfuse.com/docs/administration/authentication-and-sso)、[SCIM](https://langfuse.com/docs/administration/scim-and-org-api)、[audit logs](https://langfuse.com/docs/administration/audit-logs)。

#### Self-host SSO provider
- 支援 Auth0、Authentik、Cognito、Entra、GitHub(Enterprise)、GitLab、Google、Keycloak、JumpCloud、Okta、OneLogin、WorkOS、Custom OAuth 等。
- 來源：[self-host SSO](https://langfuse.com/self-hosting/security/authentication-and-sso)。

### 4.15 Self-host 架構（v4）

#### 元件
- Web（UI 與 API）
- Worker（非同步處理）
- AI Gateway（optional、beta）
- Postgres 15+（建議 16）
- ClickHouse **25.12+**
- Redis / Valkey 7.0+
- S3 / Blob

來源：[self-hosting](https://langfuse.com/self-hosting)、[v3→v4 upgrade](https://langfuse.com/self-hosting/upgrade/upgrade-guides/upgrade-v3-to-v4)。

#### 最低資源需求
| 元件 | 最低需求 |
|---|---|
| Web | 2 CPU / 4 GiB |
| Worker | 2 CPU / 4 GiB |
| Postgres | 2 CPU / 4 GiB |
| Redis | 1 CPU / 1.5 GiB |
| ClickHouse | 2 CPU / 8 GiB |

- Worker 依 CPU 擴展；高負載時可以把 ingestion 路由拆成獨立的 web deployment。
- 來源：[scaling](https://langfuse.com/self-hosting/configuration/scaling)。

#### 部署選項
- Docker Compose：只適合測試，共 7 個服務。
- Helm：正式環境用。
- AWS / GCP / Azure 官方 Terraform module。
- Render、Railway：社群維護。
- 來源：[self-hosting](https://langfuse.com/self-hosting)。

#### v4 遷移
三個步驟：
1. 先升 ClickHouse。
2. 升 server，用 `LANGFUSE_MIGRATION_V4_WRITE_MODE=legacy|dual` 維持舊行為。
3. 升 SDK、evaluators、exports，再處理歷史資料：自動 backfill（約需 3 倍 ClickHouse 磁碟），或等 retention 自然滾掉。完成後切到 `events_only`。

切到 `events_only` 之後：
- legacy ingestion 中，只有 `score-create` 還能用。
- 舊的讀取 API 回 404。
- trace-level evaluator 停止執行。

v3 的 security patch 只到 **2027-01-31**。來源：[versioning](https://langfuse.com/self-hosting/upgrade/versioning)。

### 4.16 Data retention、masking、刪除、加密

#### Data retention
- 每個 project 單獨設定，最少 3 天。
- 會刪：traces、observations、scores、media。
- 不會刪：audit logs、dataset items。
- 方案：Cloud 要 Pro / Enterprise；self-host 要 EE。
- 「Data access」（30 天、90 天、3 年）指的是 UI / API 能看到多久的歷史，不等於 retention。
- 來源：[data retention](https://langfuse.com/docs/administration/data-retention)、[access vs retention](https://langfuse.com/faq/all/data-access-vs-data-retention)。

#### Data deletion
- 可以刪單一 trace、批次（一次最多 1,000 個）、依 filter、整個 project、整個 org。
- 刪除是非同步的，通常 15 分鐘內完成。刪資料不會退回已計費的 units。
- 來源：[data deletion](https://langfuse.com/docs/administration/data-deletion)。

#### Masking
- **Client-side**（OSS 就有）：SDK 在送出前遮罩。Python 新增 `mask_otel_spans` export 階段 hook，第三方 span 也能遮（[2026-06-16](https://langfuse.com/changelog/2026-06-16-python-sdk-export-stage-masking)）。
- **Server-side ingestion masking（只限 self-host EE）**：
  - Worker 寫進 ClickHouse 前，會把資料 POST 到 `LANGFUSE_INGESTION_MASKING_CALLBACK_URL`。
  - 預設 timeout 500 ms，且預設 fail open（失敗時照原樣寫入）。
  - 原文會先以未遮罩的形式落在 blob storage。
- 來源：[masking](https://langfuse.com/docs/observability/features/masking)、[server-side masking](https://langfuse.com/self-hosting/security/data-masking)。

#### 加密
- Cloud：TLS 1.2，靜態資料 AES-256。
- Self-host：
  - LLM 金鑰用 `ENCRYPTION_KEY` 加密。
  - event bucket 加密屬 EE。
  - FIPS 140-3 mode 只限 Government 方案（[2026-10-23](https://langfuse.com/changelog/2026-10-23-fips-mode)）。
- 來源：[encryption](https://langfuse.com/self-hosting/configuration/encryption)。

### 4.17 OSS 與 EE 的分界

- **授權方式**：EE 程式碼放在四個 `ee` 目錄，原始碼一起公開，但沒有 `LANGFUSE_EE_LICENSE_KEY` 不會執行。來源：[handbook open-source](https://langfuse.com/handbook/chapters/open-source)、[license-key](https://langfuse.com/self-hosting/license-key)。
- **EE 解鎖的功能（官方清單）**：
  - project-level roles
  - protected prompt labels
  - data retention
  - server-side ingestion masking
  - audit logs（含 read-access）
  - UI customization
  - organization creators
  - Org Management API 與 SCIM
  - Instance Management API
  - external media storage
  - S3 / Bedrock IAM role auth
  - event bucket encryption
  - org LLM connections via API
  - AI Gateway 的 group budgets、guardrails、model policies

  Government 方案另外加 FIPS、hardened images、air-gapped 部署。
- **GitHub 目錄（gh 實查）**：
  - `web/src/ee/features`：access-audit-log、admin-api、audit-log-viewer、billing、external-media-storage、groups、multi-tenant-sso、public-sharing、scim、sfdc-sync、sso-settings、storage-role-auth、support-access、ui-customization、verified-domains
  - `worker/src/ee`：cloudSpendAlerts、cloudUsageMetering、dataRetention、fipsMode、meteringDataPostgresExport、usageThresholds
  - `packages/shared/src/server/ee`：bedrockRoleAuth、clickhouseBilling、customerRoleAuth、encryption、externalMediaStorageEndpointValidation、fips、ingestionMasking、licenseCheck、storageRoleAuth
- **OSS 免費就有、容易誤會的項目**：Enterprise SSO、SSO enforcement、org RBAC、blob export、alerts（需要 v4）、Halo（beta）、AI Gateway、MCP、CLI，以及**所有 eval、annotation、prompt、dataset、playground 功能**，用量不限。來源：[pricing（PricingTable.tsx）](https://langfuse.com/pricing)。
- **未查證**：第三方說 LLM-as-judge 等功能在 2025-06 開源成 MIT，沒有找到一手來源。`public-sharing` 與 `support-access` 是否需要 license 也未查證。

### 4.18 定價

#### Cloud
來源：[pricing](https://langfuse.com/pricing)，取自 docs repo 的 `PricingTable.tsx`、`pricing-calculator-math.ts`。

| | Hobby | Core | Pro | Enterprise |
|---|---|---|---|---|
| 月費 | 免費 | $29 | $199 | $2,499 |
| 包含 units / 月 | 50k（不可超量） | 100k | 100k | 100k |
| Data access | 30 天 | 90 天 | 3 年 | 3 年 |
| Users | 2 | 不限 | 不限 | 不限 |
| Annotation queues | 1 | 3 | 不限 | 不限 |
| Alerts | 2 | 20 | 50 | 100 |
| Data retention 管理 | 無 | 無 | 有 | 有 |

- **超量價（每 100k units）**：100k–1M 是 $8；1M–10M 是 $7；10M–50M 是 $6.5；50M 以上是 $6。
- **Billable unit** = traces + observations + scores + Topics 的 facet results，各算 1。LLM-as-judge 與 experiments 自己產生的資料也算。來源：[billable units](https://langfuse.com/docs/administration/billable-units)。
- **Teams add-on**：$300 / 月，加在 Pro 上，提供 Enterprise SSO、project roles、protected labels、blob export。
- **只在 Enterprise**：audit logs、SCIM、PrivateLink、SLA。
- **AI Gateway**：每個 generation 算 1 unit。來源：[gateway pricing](https://langfuse.com/faq/all/ai-gateway-pricing)。

#### Self-host
來源：[pricing-self-host](https://langfuse.com/pricing-self-host)。

| 方案 | 內容 |
|---|---|
| Open Source | 免費 |
| Enterprise | Custom，與 ClickHouse Cloud / BYOC / Private 綁售；官方寫 Langfuse 的價格疊加在 ClickHouse 商業方案上 |
| Government | Custom |

#### 行銷宣稱
- Cloud 規模：「>80M traces/day、>5B tracing events/month」。來源：[enterprise](https://langfuse.com/enterprise)。

### 4.19 2026 年重要變化

#### ClickHouse 收購（2026-01-16）
- Langfuse 官方說法：roadmap 不變、持續 OSS 與 self-host、「no planned changes to licensing」。
- ClickHouse 同一天宣布 $400M Series D（Dragoneer 領投），並說收購是為了「to enter LLM observability」。
- 交易條款雙方都沒有揭露。$15B 估值只出現在第三方報導，屬未查證。
- 來源：[Langfuse blog](https://langfuse.com/blog/joining-clickhouse)、[ClickHouse](https://clickhouse.com/blog/clickhouse-raises-400-million-series-d-acquires-langfuse-launches-postgres)、[agnost.ai（第三方）](https://agnost.ai/blog/langfuse-clickhouse-acquisition-what-it-means)。
- 收購後已經看得到的整合：
  - 可以用 ClickHouse Cloud 帳號登入（[2026-05-18](https://langfuse.com/changelog/2026-05-18-sign-in-with-clickhouse-cloud)）
  - self-host Enterprise 改成與 ClickHouse 方案綁售
  - LICENSE 版權方改成 ClickHouse, Inc.
  - v4 最低需求 ClickHouse 25.12

#### v4 時程
| 日期 | 事件 |
|---|---|
| 2026-03-10 | 新架構開始推到 Cloud（[simplify for scale](https://langfuse.com/changelog/2026-03-10-simplify-for-scale)） |
| 2026-04-14 | 之後新建的 Cloud org 預設就是 v4 |
| 2026-07-29 | v4.0.0 GitHub release（gh） |
| 2026-08-17 | 正式宣布 GA（[v4 is live](https://langfuse.com/changelog/2026-08-17-langfuse-v4)） |
| 2026-10-14 | Python SDK v5 / JS SDK v6（[changelog](https://langfuse.com/changelog/2026-10-14-python-sdk-v5-js-sdk-v6)） |
| 2026-11-16 | Cloud 改成只跑 v4 |

#### 新產品線
- **AI Gateway**：
  - Rust 寫成，兩個 namespace：`/openai/v1`、`/anthropic/v1`。原樣轉發，每個 generation 批次以 OTLP 上傳（沒有 durable delivery）。
  - budgets 用 Redis 計數，guardrails 支援 regex 與外部 provider。
  - [2026-11-04 public beta](https://langfuse.com/changelog/2026-11-04-ai-gateway-public-beta)，之後幾乎每天新增 provider、budgets、guardrails、model access policies，到 12-04 都還在加。
  - 來源：[gh README](https://github.com/langfuse/langfuse/blob/main/ai-gateway/README.md)、[gateway overview](https://langfuse.com/docs/gateway/overview)。
- **Halo**（站內 agent）：
  - [2026-06-19 public beta](https://langfuse.com/changelog/2026-06-19-langfuse-assistant-public-beta)；[2026-09-03](https://langfuse.com/changelog/2026-09-03-langfuse-assistant) 起可以建 dataset / dashboard，並在 sandbox 跑程式。
  - 改資料前會停下來等使用者核准，權限不超過使用者本身。
  - 來源：[Halo](https://langfuse.com/docs/api-and-data-platform/features/halo)。
- **Monitors / Alerts**：
  - [2026-06-19](https://langfuse.com/changelog/2026-06-19-monitors) 推出，可通知 Slack、webhook、GitHub Actions。
  - 之後陸續加入 PagerDuty（2026-11-02）、evaluator alerts（2026-09-02）、billable-unit alerts（2026-11-30）。
  - 來源：[alerts](https://langfuse.com/docs/observability/features/alerts)。
- **其他**：
  - Topics（trace 分群，[2026-11-24](https://langfuse.com/changelog/2026-11-24-topics)）
  - Pulse（[2026-07-28](https://langfuse.com/changelog/2026-07-28-langfuse-pulse)）
  - Full-text search（[2026-05-27](https://langfuse.com/changelog/2026-05-27-clickhouse-full-text-search-fast-mode)）
  - Filter search bar 與 Ask AI（2026-06-19 / 06-26）
  - Skill management（[2026-11-03](https://langfuse.com/changelog/2026-11-03-skill-management)）
  - Cloud 日本區（[2026-04-27](https://langfuse.com/changelog/2026-04-27-langfuse-cloud-japan)）

#### 發版節奏（gh）
- 2026 年共發了 235 個 release；v4 線大約每個工作天一個 minor 版本，同時持續發 v3 patch（v3.227.1，2026-11-10）。
- 官方 handbook 寫「GitHub Release multiple times a week」。

## 5. 功能矩陣

圖例：
- ✅ 有
- ◐ 部分
- ❌ 無
- EE = self-host 需要 Enterprise license
- 「Cloud 方案」欄寫最低可用的方案
- gatelane 現況依 2026-12-06 `feature/langfuse-tracing-core` 的程式碼判斷：
  - Worker：`apps/worker/src/tracing-api.ts`、`tracing-store.ts`、`otlp.ts`
  - migration：`0003_tracing.sql`
  - Dashboard：`apps/dashboard/src/pages/`
- 計畫期別對應 `docs/plans/langfuse-parity.md`。「未排期」代表該文件沒有列，建議新增期別。

### 5.1 資料模型與 Ingestion

| Langfuse 功能項 | Langfuse OSS | Langfuse Cloud / EE | gatelane 現況 | gatelane 計畫期別 |
|---|---|---|---|---|
| Trace / observation 階層、parent id | ✅ | ✅ 所有方案 | ✅ `traces` + `observations` 兩張表，用 `parent_observation_id` 串樹 | P1（完成） |
| v4 observations-centric 單表、immutable append-only | ✅ v4 | ✅ Cloud 只有 v4 | ❌ 採 v3 語意：兩張表，依 id upsert | 未排期（評估是否需要；upsert 是 v4 的超集合） |
| 10 種 observation type | ✅ | ✅ | ◐ 有 9 種，缺 `evaluator` | P1 補小洞 |
| Session（sessionId 聚合） | ✅ | ✅ | ✅ 由 `traces.session_id` 聚合 | P1 / P2（完成） |
| User（userId）與 Users 頁 | ✅ | ✅ | ◐ 有欄位與篩選，沒有 Users 頁 | 未排期 |
| Environment / release / version / tags / metadata | ✅ | ✅ | ✅ 有欄位（tags 與 metadata 存 JSON text） | P1（完成） |
| Level / statusMessage | ✅ | ✅ | ✅ | P1（完成） |
| usage_details / cost_details 任意 key（cache read、reasoning 等） | ✅ | ✅ | ◐ 只有 `tokens_in`、`tokens_out`、`cost_usd` | 未排期（建議併入 P3 model price） |
| completionStartTime（TTFT） | ✅ | ✅ | ✅ 有欄位 | P1（完成） |
| Prompt 連結（promptName / version） | ✅ | ✅ | ✅ 有欄位，但沒有 prompt 實體 | P4 |
| Multi-modal / media 上傳 | ✅ | ✅（beta 期間免費） | ❌ | 未排期 |
| Legacy `POST /api/public/ingestion` 批次事件 | ◐ v4 只剩 `score-create` | ◐ 同左 | ✅ `POST /v1/ingestion`（trace / span / generation / event / observation create、update，加上 score-create） | P1（完成，但對應的是已 sunset 的格式） |
| OTLP/HTTP JSON | ✅ | ✅ | ✅ `POST /v1/otel/v1/traces` | P1（完成） |
| OTLP/HTTP protobuf | ✅ | ✅ | ❌ 回 415 | P6 |
| OTLP gRPC | ❌ | ❌ | ❌ | 不需要 |
| 路徑相容 `/api/public/otel/v1/traces` 與 `/api/public/*` | ✅ | ✅ | ❌ 路徑是 `/v1/*` | 未排期（建議 P6 前移） |
| `x-langfuse-ingestion-version: 4` header | ✅ | ✅ | ❌（不檢查，但也不影響寫入） | 不需要（可忽略此 header） |
| 屬性對應：`langfuse.*`、`gen_ai.*`、OpenInference | ✅ | ✅ | ✅ `otlp.ts` | P1（完成） |
| 屬性對應：MLflow | ✅ | ✅ | ❌ | 未排期 |
| Basic auth（`pk:sk`） | ✅ | ✅ | ◐ Bearer 或 Basic，secret 當 token；只有單一 token | P1（完成） |
| Client-side masking | ✅ | ✅ | ❌（gatelane 沒有 tracing SDK） | P6 |
| Server-side ingestion masking | ❌ | EE / 未列 Cloud | ❌ | 未排期（與安全定位相關，建議做） |
| Sampling | ✅（SDK） | ✅ | ❌ | P6 |
| Python / TS tracing SDK | ✅ | ✅ | ❌（engine 有 `exportTurnsToOTel`，但沒接線） | P6 |
| Framework 整合（官方約 46 個 framework 頁） | ✅ | ✅ | ◐ 走 OTel 的 framework 理論上能接 JSON exporter | P6 |

### 5.2 Tracing UI、Metrics、Cost

| Langfuse 功能項 | Langfuse OSS | Langfuse Cloud / EE | gatelane 現況 | gatelane 計畫期別 |
|---|---|---|---|---|
| Traces / observations 表格與欄位篩選 | ✅ | ✅ | ✅ `Traces.tsx`：user / session / tag / name / since，分頁 | P2（完成） |
| Filter search bar、全文搜尋 | ✅ v4 | ✅ | ❌ | 未排期 |
| 自然語言篩選（Ask AI） | ◐ beta | ◐ beta | ❌ | 未排期 |
| Saved views、欄位顯示設定 | ✅ | ✅ | ❌ | 未排期 |
| Trace tree | ✅ | ✅ | ✅ `TraceDetail.tsx` | P2（完成） |
| Timeline（甘特圖） | ✅ | ✅ | ◐ 樹節點旁有 timeline bar | P2（完成） |
| Agent graph | ✅ | ✅ | ❌ | 未排期 |
| Session view / replay | ✅（2026-12-01 起與 trace 用同一套檢視） | ✅ | ✅ `Sessions.tsx` 列表與詳情 | P2（完成） |
| Comments、corrections | ✅ | ✅ | ❌ | 未排期 |
| Public sharing | ✅（可停用） | ✅ | ❌ | 未排期 |
| Batch actions（加進 dataset / queue、刪除） | ✅ | ✅ | ❌ | P3（加進 dataset 的部分） |
| 內建 dashboard（cost / latency / usage / scores） | ✅ | ✅ | ◐ `Metrics.tsx`：cost、tokens、generations、p95 latency、generation error rate，可依 model 分 | P2（完成） |
| 自訂 dashboard 與 widgets（9 種圖表） | ✅ | ✅ | ❌ | 未排期 |
| Metrics API v2（views、dimensions、metrics、row_limit） | ✅ v4 | ✅ | ◐ 只有 `GET /v1/metrics/daily`（日期 × model），格式相當於 Cloud 已移除的 v1 | 未排期 |
| Monitors / Alerts（Slack、PagerDuty、webhook） | ✅ v4 | ✅ Hobby 2 個 … Enterprise 100 個 | ❌（canary 的監測是另一套機制） | 未排期 |
| Model price definitions（regex 比對、tiers、project / org 層） | ✅ | ✅ | ❌（只吃 ingest 時帶的 `cost_usd`） | P3 |
| Tokenizer 推算 usage | 已於 2026-11-06 停用 | 同左 | ❌ | 不需要 |
| Topics、Pulse | ◐ | ✅ | ❌ | 未排期 |

### 5.3 評分、資料集、Prompt、Playground

| Langfuse 功能項 | Langfuse OSS | Langfuse Cloud / EE | gatelane 現況 | gatelane 計畫期別 |
|---|---|---|---|---|
| Scores：NUMERIC / CATEGORICAL / BOOLEAN | ✅ | ✅ | ✅ | P1（完成） |
| Scores：TEXT / CORRECTION | ✅ | ✅ | ❌ | 未排期（P3 時一併補上） |
| Score 掛在 trace、observation、session、experiment run 上 | ✅ | ✅ | ◐ 有 trace、observation、session；沒有 run | P1 / P3 |
| Score source：API / EVAL / ANNOTATION | ✅ | ✅ | ✅ 有欄位 | P1（完成） |
| Score configs（範圍、類別、archive） | ✅ | ✅ | ❌ | P3 |
| UI 手動評分 | ✅ | ✅ | ✅ `ScoreForm`（trace 與 observation） | P2（完成） |
| Score analytics | ✅ | ✅ | ◐ `Scores.tsx` 有列表與篩選，沒有分析 | 未排期 |
| LLM-as-a-judge：observation-level、filter、sampling、delay、variable mapping | ✅ | ✅ | ❌（judge 只用在離線 gate / eval） | P3 |
| Evaluator 模板庫、版本、API / MCP 管理 | ✅ | ✅ | ❌ | P3 |
| Code evaluators | ✅（self-host 用自己的 executor） | ✅ | ◐ 離線 eval 有 judge（`packages/cli`、`packages/source-prod-slice`），不是線上 evaluator | P3 |
| Annotation queues（指派、per-queue score configs） | ✅ | ✅ Hobby 1 條 / Core 3 條 / Pro 以上不限 | ❌ | P3 |
| Datasets（items、schema、版本、folders） | ✅ | ✅ | ◐ 有 freeze-slice（content-addressed）與 `Datasets.tsx` 列表 | 既有 + P3 |
| 從 trace 建立 dataset item | ✅ | ✅ | ❌ | P3 |
| Experiments：SDK runner（`run_experiment`） | ✅ | ✅ | ◐ 有 replay、compare、簽章報告（CLI 與 Worker） | 既有 |
| Experiments：UI prompt experiments 與比較 UI | ✅ | ✅ | ◐ `ReplayRuns.tsx` 列表 | 既有 + P4 / P5 |
| Promotion gate（贏過 baseline 才自動放量，否則 rollback） | ❌ | ❌ | ✅ `Promotions.tsx`、canary | gatelane 差異化 |
| Prompt：版本、labels、config | ✅ | ✅ | ❌ | P4 |
| Protected prompt labels | ❌ | EE / Pro + Teams | ❌ | P4（可考慮免費提供） |
| Prompt SDK 快取（TTL、fallback）、composability、placeholders | ✅ | ✅ | ❌ | P4 |
| Prompt 變更 webhooks、Slack、GitHub | ✅ | ✅ | ❌ | P4 |
| Playground（多模型、tools、structured output、從 generation 開啟） | ✅ | ✅ | ❌ | P5 |
| LLM connections（project / org 層） | ✅（org API 屬 EE） | ✅ | ◐ engine 有 LLM provider 設定（`packages/gatelane-engine/src/llm.ts`），Worker 還沒有 | P5 |

### 5.4 平台面

| Langfuse 功能項 | Langfuse OSS | Langfuse Cloud / EE | gatelane 現況 | gatelane 計畫期別 |
|---|---|---|---|---|
| Public API 讀取（observations v2、scores v3） | ✅ | ✅ | ◐ 自家 `/v1/traces`、`/v1/sessions`、`/v1/scores` | P1（形狀不相容） |
| MCP server | ✅ | ✅ | ❌ | 未排期 |
| CLI | ✅ | ✅ | ✅ 有 gatelane CLI，但用途是 gate / eval | 既有 |
| Blob export、PostHog / Mixpanel | ✅ | Pro + Teams | ❌ | 未排期 |
| 多 org、多 project | ✅ | ✅ | ❌ | 非目標（roadmap 明列） |
| Org-level RBAC | ✅ | ✅ | ❌ | 非目標 |
| Project roles、SCIM、audit logs | EE | Pro + Teams / Enterprise | ◐ 有 `AuditLog.tsx`（gatelane 自己的操作稽核） | 非目標（audit log 已有基礎） |
| Data retention、data deletion API | EE / ✅ | Pro 以上 / ✅ | ❌ | 未排期 |
| AI Gateway（budgets、guardrails） | ✅ beta | ✅ beta | ❌（capture endpoint 是收資料，不是 proxy） | 未排期，需另外評估 |
| 站內 agent（Halo） | ◐ beta | ◐ beta | ❌ | 不建議跟進 |
| Red team、attack library、pre-prod 安全掃描 | ❌ | ❌ | ✅ `Scan.tsx`、`docs/attack-library.md` | gatelane 差異化 |
| 部署：免 ClickHouse 的輕量版 | ◐ langfuse-lite（只給本機用） | ❌ | ✅ Cloudflare Workers + D1 | 既有優勢 |

## 6. 對 gatelane 的建議

### 6.1 要借鏡什麼，對應哪一期

1. **先把「官方 SDK 接得進來」做完。** 這比做新頁面更重要，建議從 P6 拆出來提前做。
   - 在 Worker 加路徑 alias：`/api/public/otel/v1/traces` 與 `/api/public/scores`，分別指向既有 handler。
   - OTLP 支援 protobuf 解碼，並接受 gzip。
   - 接受並忽略 `x-langfuse-ingestion-version` header。

   完成後，Langfuse Python v5 / JS v6 SDK 與所有 OTel 整合，只要改 `LANGFUSE_BASE_URL` 就能接 gatelane。這也是「對齊 Langfuse」最容易驗證的指標。依據見 4.2 與 4.13。
2. **P1 小修。**
   - `OBSERVATION_TYPES` 補上 `evaluator`。
   - 加 `usage_details`、`cost_details` 兩個 JSON 欄位，用來放 cache read、reasoning tokens 等，保留 `tokens_in`、`tokens_out` 作為彙總。
   - scores 補上 `TEXT` 與 `CORRECTION` 兩種 data type。
   - 以上都是 migration 層級的小改動。
3. **P3 依 Langfuse 2026 的新形態設計，不要照抄已退場的版本。**
   - Evaluator 直接做 **observation-level**：用 filter 加 sampling 加 delay 選 observation，variable mapping 用 JSONPath 從 input / output / metadata 取值。trace-level evaluator 在 v4 已停止執行。
   - Evaluator 與 rule 分開，evaluator 要有版本，judge 的結果寫成 `source=EVAL` 的 score，並帶 execution trace。
   - Annotation queue 照 Langfuse 的最小模型做：items 只有 `PENDING` / `COMPLETED` 兩種狀態，以 queue 為單位指派人員，每條 queue 綁一組 score configs。
   - Model price 用「project 自訂優先、內建表兜底、regex 比對、支援 pricing tiers」的模型。不需要做 tokenizer，Langfuse 自己已在 2026-11-06 停用。
4. **P4 Prompt 管理。**
   - 照 Langfuse 的語意做：版本不可變、labels 可移動、`production` 與 `latest` 有特殊意義、config JSON、`{{var}}` 變數、message placeholders、prompt references（composability）、SDK 端的 TTL 快取加 stale-while-revalidate 加 fallback。
   - protected labels 在 Langfuse 是付費功能（EE / Pro + Teams）。gatelane 可以免費提供，並和 promotion gate 綁在一起：只有通過 gate 的版本才能移動 `production` label。這是自然的差異化。
5. **P5 Playground**：最少要做到「從 trace 裡的 generation 一鍵開啟、改參數重跑、存成 prompt 新版本」。多模型 side-by-side 可以晚點做。
6. **還沒排期、建議新增一期（例如 P7「營運面」）的項目**：
   - Metrics API v2 形狀的查詢端點（views × dimensions × metrics）
   - 自訂 dashboard
   - Monitors / Alerts（webhook、Slack）
   - 全文搜尋
   - Users 頁
   - Agent graph
   - Comments
   - Batch actions

   其中 alerts 與 gatelane 的 canary / rollback 天然相連，優先度可以排高一點。

### 6.2 差異化機會

- **把 promotion gate 做成 Langfuse 資料的下游。**
  - Langfuse 2026-04 的 experiments 重做（見 4.10）讓 experiment 成為一級概念，但官方文件裡沒有「贏過 baseline 就自動放量、否則 rollback」這個原語，也沒有簽章報告。
  - gatelane 收到 Langfuse 相容的 trace 後，可以直接 freeze-slice、replay、gate，等於「用 Langfuse SDK 收資料，用 gatelane 決定能不能上線」。
- **安全是 Langfuse 的空白區。**
  - Langfuse 的安全能力只有 runtime 端：AI Gateway guardrails（regex、PII、secrets、prompt injection、外部 moderation）與 `guardrail` observation type。
  - 它沒有 pre-production red team、attack library、滲透測試報告。gatelane 可以把 red team 結果寫成 score（`source=EVAL`，name 例如 `security.prompt_injection`），也可以寫成 `guardrail` observation，讓安全結果和品質分數出現在同一個介面。
- **Server-side masking 免費提供。** Langfuse 把它放在 EE，而且預設 fail open、原文會先落在 blob。gatelane 可以在 Worker 寫入 D1 前做 fail-closed 的遮罩，安全定位的產品這樣做說得通。
- **部署門檻低。** Langfuse v4 需要 ClickHouse 25.12、Postgres、Redis、S3，self-host Enterprise 還綁 ClickHouse 商業方案。gatelane 只需要 Workers + D1，部署一條指令。
  - 代價：D1 的查詢量與資料量上限遠低於 ClickHouse。以下是推論，需要 benchmark 驗證：大量 trace 時要規劃 retention 或分片。
- **不建議跟進的項目**：
  - 多 org、RBAC、SCIM：roadmap 已列為非目標。
  - Halo 這類站內 agent：投入大，與 gate 定位無關。
  - AI Gateway：Langfuse 的 gateway 也還在 beta 快速迭代。gatelane 如果要做 runtime 攔截，應該另立研究題目。

## 7. 來源清單（存取日期皆為 2026-12-06）

- GitHub（`gh api`）：`repos/langfuse/langfuse`、`repos/langfuse/langfuse/releases/latest`、`repos/langfuse/langfuse/releases`（2026 年分頁計數）、`repos/langfuse/langfuse/contents/{LICENSE,ee,web/src/ee/features,worker/src/ee,packages/shared/src/server/ee,ai-gateway}`、`repos/langfuse/langfuse-python`、`repos/langfuse/langfuse-js`（含 releases/latest）、`repos/langfuse/langfuse-docs` main branch 原始檔（docs、changelog、pricing 元件）
- gatelane 程式碼：`apps/worker/src/tracing-api.ts`、`apps/worker/src/tracing-store.ts`、`apps/worker/src/otlp.ts`、`0003_tracing.sql`、`apps/dashboard/src/pages/*.tsx`、`docs/plans/langfuse-parity.md`
- 註：langfuse.com 部分頁面用 Groundlane 抓取時回 502，這些頁面改讀 `.md` 版本或 `langfuse-docs` repo 的原始檔，URL 仍標為對應的 langfuse.com 網址。

- https://agnost.ai/blog/langfuse-clickhouse-acquisition-what-it-means
- https://agnost.ai/blog/langfuse-clickhouse-acquisition-what-it-means【第三方】
- https://api.reference.langfuse.com
- https://baeseokjae.github.io/posts/langfuse-clickhouse-acquisition-2026
- https://clickhouse.com/blog/clickhouse-raises-400-million-series-d-acquires-langfuse-launches-postgres
- https://clickhouse.com/blog/clickhouse-raises-400-million-series-d-acquires-langfuse-launches-postgres（Groundlane
- https://clickhouse.com/sitemap
- https://cloud.langfuse.com
- https://cloud.langfuse.com/api/public/mcp
- https://cloud.langfuse.com/api/public/projects
- https://cloud.langfuse.com/generated/api/openapi.yml
- https://cloud.langfuse.com/generated/api/openapi.yml]
- https://cloud.langfuse.com/generated/api/openapi.yml（curl
- https://cloud.langfuse.com/generated/api/openapi.yml（含
- https://cloud.langfuse.com/generated/organizations-api/openapi.yml
- https://dev.to/shubhampalriwala/clickhouse-acquired-langfuse-is-langfuse-still-open-source-and-safe-to-use-and-what-are-the-1pna
- https://github.com/langfuse/langfuse-cli
- https://github.com/langfuse/langfuse-docs/blob/main/
- https://github.com/langfuse/langfuse-js/releases
- https://github.com/langfuse/langfuse-js/releases/tag/v6.0.0
- https://github.com/langfuse/langfuse-js/releases/tag/v6.2.0
- https://github.com/langfuse/langfuse-k8s
- https://github.com/langfuse/langfuse-lite
- https://github.com/langfuse/langfuse-python/releases
- https://github.com/langfuse/langfuse-python/releases/tag/v5.0.1
- https://github.com/langfuse/langfuse-python/releases/tag/v5.3.0
- https://github.com/langfuse/langfuse-terraform-aws
- https://github.com/langfuse/langfuse-terraform-azure
- https://github.com/langfuse/langfuse-terraform-gcp
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/__tests__/server/unit/ingestion-write-mode.servertest.ts
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/__tests__/server/unit/ingestion-write-mode.servertest.ts#L140-L176
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/__tests__/server/unit/ingestion-write-mode.servertest.ts#L160-L169
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/__tests__/server/unit/ingestion-write-mode.servertest.ts#L348-L460
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/__tests__/server/unit/ingestion-write-mode.servertest.ts#L526-L560
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/env.mjs
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/env.mjs#L740-L744
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/pages/api/public/ingestion.ts
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/pages/api/public/ingestion.ts#L208-L230
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/pages/api/public/ingestion.ts#L274-L284
- https://github.com/langfuse/langfuse/blob/0d4a39011c1fbefb5e97af4cb2419aa670b8316a/web/src/pages/api/public/ingestion.ts#L63-L64
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/pages/api/public/otel/v1/traces/index.ts
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/pages/api/public/otel/v1/traces/index.ts#L100-L108
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/pages/api/public/otel/v1/traces/index.ts#L29-L43
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/pages/api/public/otel/v1/traces/index.ts#L48-L92
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts#L212-L221
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts#L257-L269
- https://github.com/langfuse/langfuse/blob/520f4d6a07c3d89a9767cf93be0d9643755f0085/web/src/server/otel/processOtelIngestion.ts#L55-L101
- https://github.com/langfuse/langfuse/blob/5a31664cbc3008938f984f8cb7e690d13a465a4e/fern/apis/server/definition/ingestion.yml
- https://github.com/langfuse/langfuse/blob/763a8488e499f1fc250ab836aec068e6507eae9a/packages/shared/src/server/ingestion/types.ts
- https://github.com/langfuse/langfuse/blob/763a8488e499f1fc250ab836aec068e6507eae9a/packages/shared/src/server/ingestion/types.ts#L663-L667
- https://github.com/langfuse/langfuse/blob/ea3c905cd535fb7d54c008ed8ea89d6f3ba684b9/web/src/server/otel/otelRequestBody.ts
- https://github.com/langfuse/langfuse/blob/ea3c905cd535fb7d54c008ed8ea89d6f3ba684b9/web/src/server/otel/otelRequestBody.ts#L28-L57
- https://github.com/langfuse/langfuse/blob/main/ai-gateway/README.md）：
- https://github.com/langfuse/langfuse/blob/main/web/src/components/trace/components/ObservationDetailView/ObservationDetailView.tsx
- https://github.com/langfuse/langfuse/commit/00b8271ed06cbadf74cfe8f9d117c5898df8254f
- https://github.com/langfuse/langfuse/releases/tag/v4.94.0
- https://hipaa.cloud.langfuse.com
- https://jp.cloud.langfuse.com
- https://langfuse.com
- https://langfuse.com/api/mcp
- https://langfuse.com/blog/2026-03-10-simplify-langfuse-for-scale
- https://langfuse.com/blog/2026-10-23-halo
- https://langfuse.com/blog/joining-clickhouse（ldocs:content/blog/joining-clickhouse.mdx
- https://langfuse.com/changelog/
- https://langfuse.com/changelog/2024-06-12-timeline-view
- https://langfuse.com/changelog/2025-02-11-tables-select-all
- https://langfuse.com/changelog/2025-03-13-public-api-annotation-queues]）
- https://langfuse.com/changelog/2025-03-13-public-api-annotation-queues]：
- https://langfuse.com/changelog/2025-03-21-table-peek-view
- https://langfuse.com/changelog/2025-05-20-save-table-views
- https://langfuse.com/changelog/2025-06-17-csv-download-dashboard-charts
- https://langfuse.com/changelog/2025-06-27-improved-json-handling-langchain-prompts
- https://langfuse.com/changelog/2025-06-27-improved-json-handling-langchain-prompts]
- https://langfuse.com/changelog/2025-06-28-agentic-onboarding-and-docs-mcp
- https://langfuse.com/changelog/2025-07-22-full-text-search-for-prompts
- https://langfuse.com/changelog/2025-07-22-full-text-search-for-prompts]
- https://langfuse.com/changelog/2025-08-07-annotation-queue-assignments]
- https://langfuse.com/changelog/2025-09-30-natural-language-filters
- https://langfuse.com/changelog/2025-10-23-annotate-from-compare-view]
- https://langfuse.com/changelog/2025-11-03-advanced-filtering-traces-and-observations-api
- https://langfuse.com/changelog/2025-11-03-filter-sidebar-for-tables
- https://langfuse.com/changelog/2025-11-05-langfuse-for-agents
- https://langfuse.com/changelog/2025-11-20-native-mcp-server
- https://langfuse.com/changelog/2025-12-22-tool-calls-filtering-visualization
- https://langfuse.com/changelog/2026-02-13-observation-level-evals]
- https://langfuse.com/changelog/2026-02-17-langfuse-cli
- https://langfuse.com/changelog/2026-03-10-simplify-for-scale
- https://langfuse.com/changelog/2026-05-08-self-service-enterprise-sso-setup
- https://langfuse.com/changelog/2026-05-15-blob-storage-export-field-groups
- https://langfuse.com/changelog/2026-05-18-sign-in-with-clickhouse-cloud
- https://langfuse.com/changelog/2026-05-26-langfuse-agent-skill
- https://langfuse.com/changelog/2026-05-29-mcp-update
- https://langfuse.com/changelog/2026-05-29-mcp-update]
- https://langfuse.com/changelog/2026-06-10-evaluators-via-mcp
- https://langfuse.com/changelog/2026-06-10-evaluators-via-mcp]
- https://langfuse.com/changelog/2026-06-10-scores-v3-api
- https://langfuse.com/changelog/2026-06-10-scores-v3-api]
- https://langfuse.com/changelog/2026-06-16-python-sdk-export-stage-masking
- https://langfuse.com/changelog/2026-06-19-langfuse-assistant-public-beta
- https://langfuse.com/changelog/2026-06-19-monitors
- https://langfuse.com/changelog/2026-07-08-parquet-blob-storage-exports
- https://langfuse.com/changelog/2026-07-10-project-notification-channels]
- https://langfuse.com/changelog/2026-07-17-dashboard-and-widget-operations-in-api
- https://langfuse.com/changelog/2026-07-21-boolean-score-dashboards-monitors]
- https://langfuse.com/changelog/2026-07-21-boolean-score-dashboards-monitors]）
- https://langfuse.com/changelog/2026-07-28-langfuse-pulse
- https://langfuse.com/changelog/2026-08-06-bulk-import-export-prompts
- https://langfuse.com/changelog/2026-08-06-bulk-import-export-prompts]
- https://langfuse.com/changelog/2026-08-17-langfuse-v4
- https://langfuse.com/changelog/2026-08-17-langfuse-v4]
- https://langfuse.com/changelog/2026-08-17-langfuse-v4）
- https://langfuse.com/changelog/2026-08-19-turn-scores-into-charts]
- https://langfuse.com/changelog/2026-08-21-langfuse-cli-v1
- https://langfuse.com/changelog/2026-08-22-reusable-evaluators-and-rules]
- https://langfuse.com/changelog/2026-08-24-evaluator-template-gallery]（上線
- https://langfuse.com/changelog/2026-08-24-evaluator-template-gallery]：
- https://langfuse.com/changelog/2026-08-27-restore-evaluator-versions]
- https://langfuse.com/changelog/2026-08-27-stable-evaluator-api]
- https://langfuse.com/changelog/2026-08-27-stable-evaluator-api]：
- https://langfuse.com/changelog/2026-08-28-responsive-timeline
- https://langfuse.com/changelog/2026-09-01-multi-message-prompts-and-multimodal-inputs
- https://langfuse.com/changelog/2026-09-01-multi-message-prompts-and-multimodal-inputs]：
- https://langfuse.com/changelog/2026-09-01-self-hosted-api-reference
- https://langfuse.com/changelog/2026-09-03-langfuse-assistant
- https://langfuse.com/changelog/2026-10-07-api-key-expirations
- https://langfuse.com/changelog/2026-10-13-redesigned-session-view
- https://langfuse.com/changelog/2026-10-14-python-sdk-v5-js-sdk-v6
- https://langfuse.com/changelog/2026-10-16-project-api-key-permissions
- https://langfuse.com/changelog/2026-10-22-blob-storage-score-field-groups]
- https://langfuse.com/changelog/2026-10-23-fips-mode
- https://langfuse.com/changelog/2026-10-30-slack-marketplace]
- https://langfuse.com/changelog/2026-11-02-pagerduty-integration]
- https://langfuse.com/changelog/2026-11-03-observations-api-continuation
- https://langfuse.com/changelog/2026-11-03-skill-management
- https://langfuse.com/changelog/2026-11-03-skill-management]
- https://langfuse.com/changelog/2026-11-04-ai-gateway-public-beta
- https://langfuse.com/changelog/2026-11-06-retiring-tokenization
- https://langfuse.com/changelog/2026-11-06-s3-iam-role-auth
- https://langfuse.com/changelog/2026-11-10-code-evaluators-on-your-own-executor]
- https://langfuse.com/changelog/2026-11-11-ai-gateway-openai-decisions]
- https://langfuse.com/changelog/2026-11-11-default-evaluation-model-and-batch-evaluation-via-mcp]
- https://langfuse.com/changelog/2026-11-17-read-access-audit-logs
- https://langfuse.com/changelog/2026-11-19-disable-public-sharing
- https://langfuse.com/changelog/2026-11-20-redesigned-trace-view
- https://langfuse.com/changelog/2026-11-24-topics
- https://langfuse.com/changelog/2026-11-25-decision-model-evaluators-api]
- https://langfuse.com/changelog/2026-11-26-mcp-bundled-skills
- https://langfuse.com/changelog/2026-11-26-numeric-metadata-filters
- https://langfuse.com/changelog/2026-11-26-numeric-metadata-filters）
- https://langfuse.com/changelog/2026-11-27-organization-model-definitions
- https://langfuse.com/changelog/2026-11-30-ai-gateway-decision-model-guardrails]
- https://langfuse.com/changelog/2026-11-30-billable-units-dashboards-alerts
- https://langfuse.com/changelog/2026-12-01-unified-trace-session-view
- https://langfuse.com/changelog/2026-12-01-unified-trace-session-view）
- https://langfuse.com/changelog/2026-12-02-mcp-apps-widgets
- https://langfuse.com/changelog/2026-12-02-scim-groups
- https://langfuse.com/changelog/YYYY-MM-DD-slug
- https://langfuse.com/docs/X
- https://langfuse.com/docs/administration/audit-logs（banner）
- https://langfuse.com/docs/administration/authentication-and-sso
- https://langfuse.com/docs/administration/billable-units
- https://langfuse.com/docs/administration/data-deletion
- https://langfuse.com/docs/administration/data-retention
- https://langfuse.com/docs/administration/llm-connection
- https://langfuse.com/docs/administration/llm-connection]
- https://langfuse.com/docs/administration/rbac]
- https://langfuse.com/docs/administration/rbac（ldocs:content/docs/administration/rbac.mdx）
- https://langfuse.com/docs/administration/scim-and-org-api（banner）
- https://langfuse.com/docs/administration/spend-alerts
- https://langfuse.com/docs/api-and-data-platform/features/agent-skill]
- https://langfuse.com/docs/api-and-data-platform/features/cli（ldocs:content/docs/api-and-data-platform/features/cli.mdx）
- https://langfuse.com/docs/api-and-data-platform/features/export-from-ui
- https://langfuse.com/docs/api-and-data-platform/features/export-to-blob-storage（ldocs:content/docs/api-and-data-platform/features/export-to-blob-storage.mdx）
- https://langfuse.com/docs/api-and-data-platform/features/halo
- https://langfuse.com/docs/api-and-data-platform/features/mcp-server#bundled-skills]
- https://langfuse.com/docs/api-and-data-platform/features/mcp-server]
- https://langfuse.com/docs/api-and-data-platform/features/mcp-server（ldocs:content/docs/api-and-data-platform/features/mcp-server.mdx）
- https://langfuse.com/docs/api-and-data-platform/features/public-api
- https://langfuse.com/docs/api-and-data-platform/features/public-api#authentication
- https://langfuse.com/docs/api-and-data-platform/features/public-api#base-urls
- https://langfuse.com/docs/api-and-data-platform/features/public-api#ingest-traces
- https://langfuse.com/docs/api-and-data-platform/features/public-api#observations-pagination
- https://langfuse.com/docs/api-and-data-platform/features/public-api#v2
- https://langfuse.com/docs/api-and-data-platform/features/public-api（ldocs:content/docs/api-and-data-platform/features/public-api.mdx）
- https://langfuse.com/docs/api-and-data-platform/overview
- https://langfuse.com/docs/compatibility
- https://langfuse.com/docs/compatibility#faq-cloud-cutover
- https://langfuse.com/docs/compatibility#faq-delay
- https://langfuse.com/docs/evaluation/core-concepts]
- https://langfuse.com/docs/evaluation/core-concepts]：
- https://langfuse.com/docs/evaluation/evaluation-methods/annotation-queues]
- https://langfuse.com/docs/evaluation/evaluation-methods/code-evaluators]
- https://langfuse.com/docs/evaluation/evaluation-methods/code-evaluators]：
- https://langfuse.com/docs/evaluation/evaluation-methods/decision-models]
- https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge]
- https://langfuse.com/docs/evaluation/evaluation-methods/llm-as-a-judge]：
- https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk]
- https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-sdk]（
- https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-ui]
- https://langfuse.com/docs/evaluation/experiments/compare-experiments
- https://langfuse.com/docs/evaluation/experiments/data-model
- https://langfuse.com/docs/evaluation/experiments/datasets
- https://langfuse.com/docs/evaluation/experiments/experiments-ci-cd
- https://langfuse.com/docs/evaluation/experiments/experiments-via-opentelemetry
- https://langfuse.com/docs/evaluation/experiments/experiments-via-sdk
- https://langfuse.com/docs/evaluation/experiments/experiments-via-ui
- https://langfuse.com/docs/evaluation/get-started/offline
- https://langfuse.com/docs/evaluation/get-started/online]
- https://langfuse.com/docs/evaluation/more/agentic-access]
- https://langfuse.com/docs/evaluation/more/troubleshooting-and-faq]
- https://langfuse.com/docs/evaluation/overview]
- https://langfuse.com/docs/evaluation/scores/data-model]
- https://langfuse.com/docs/evaluation/scores/data-model]：
- https://langfuse.com/docs/evaluation/scores/overview]
- https://langfuse.com/docs/evaluation/scores/score-analytics]
- https://langfuse.com/docs/gateway/features/budgets
- https://langfuse.com/docs/gateway/overview
- https://langfuse.com/docs/langfuse-lite
- https://langfuse.com/docs/metrics/features/custom-dashboards
- https://langfuse.com/docs/metrics/features/metrics-api
- https://langfuse.com/docs/metrics/features/metrics-api（ldocs:content/docs/metrics/features/metrics-api.mdx）
- https://langfuse.com/docs/metrics/overview
- https://langfuse.com/docs/observability/data-model
- https://langfuse.com/docs/observability/data-model）
- https://langfuse.com/docs/observability/features/agent-graphs
- https://langfuse.com/docs/observability/features/alerts
- https://langfuse.com/docs/observability/features/alerts]
- https://langfuse.com/docs/observability/features/comments
- https://langfuse.com/docs/observability/features/comments]
- https://langfuse.com/docs/observability/features/corrections
- https://langfuse.com/docs/observability/features/corrections]
- https://langfuse.com/docs/observability/features/environments
- https://langfuse.com/docs/observability/features/environments）
- https://langfuse.com/docs/observability/features/events-table-charts
- https://langfuse.com/docs/observability/features/filter-search-bar
- https://langfuse.com/docs/observability/features/full-text-search
- https://langfuse.com/docs/observability/features/log-levels
- https://langfuse.com/docs/observability/features/log-levels）
- https://langfuse.com/docs/observability/features/masking
- https://langfuse.com/docs/observability/features/masking）
- https://langfuse.com/docs/observability/features/messages
- https://langfuse.com/docs/observability/features/messages）
- https://langfuse.com/docs/observability/features/metadata
- https://langfuse.com/docs/observability/features/metadata）
- https://langfuse.com/docs/observability/features/multi-modality
- https://langfuse.com/docs/observability/features/multi-modality）
- https://langfuse.com/docs/observability/features/observation-types
- https://langfuse.com/docs/observability/features/observation-types]
- https://langfuse.com/docs/observability/features/observation-types）
- https://langfuse.com/docs/observability/features/pulse
- https://langfuse.com/docs/observability/features/queuing-batching
- https://langfuse.com/docs/observability/features/releases-and-versioning
- https://langfuse.com/docs/observability/features/releases-and-versioning）
- https://langfuse.com/docs/observability/features/sampling
- https://langfuse.com/docs/observability/features/sampling）
- https://langfuse.com/docs/observability/features/sessions
- https://langfuse.com/docs/observability/features/sessions）
- https://langfuse.com/docs/observability/features/tags
- https://langfuse.com/docs/observability/features/tags）
- https://langfuse.com/docs/observability/features/token-and-cost-tracking
- https://langfuse.com/docs/observability/features/token-and-cost-tracking）
- https://langfuse.com/docs/observability/features/topics
- https://langfuse.com/docs/observability/features/trace-ids-and-distributed-tracing
- https://langfuse.com/docs/observability/features/trace-ids-and-distributed-tracing）
- https://langfuse.com/docs/observability/features/url
- https://langfuse.com/docs/observability/features/user-feedback
- https://langfuse.com/docs/observability/features/user-feedback]
- https://langfuse.com/docs/observability/features/users
- https://langfuse.com/docs/observability/features/users）
- https://langfuse.com/docs/observability/get-started
- https://langfuse.com/docs/observability/overview
- https://langfuse.com/docs/observability/sdk/advanced-features
- https://langfuse.com/docs/observability/sdk/advanced-features#filtering-by-instrumentation-scope
- https://langfuse.com/docs/observability/sdk/instrumentation
- https://langfuse.com/docs/observability/sdk/instrumentation#client-lifecycle--flushing
- https://langfuse.com/docs/observability/sdk/instrumentation）
- https://langfuse.com/docs/observability/sdk/overview
- https://langfuse.com/docs/observability/sdk/upgrade-path
- https://langfuse.com/docs/observability/sdk/upgrade-path/js-v4-to-v5
- https://langfuse.com/docs/observability/sdk/upgrade-path/js-v5-to-v6
- https://langfuse.com/docs/observability/sdk/upgrade-path/python-v3-to-v4
- https://langfuse.com/docs/observability/sdk/upgrade-path/python-v4-to-v5
- https://langfuse.com/docs/prompt-and-skill-management/concepts
- https://langfuse.com/docs/prompt-and-skill-management/concepts]
- https://langfuse.com/docs/prompt-and-skill-management/concepts]：
- https://langfuse.com/docs/prompt-and-skill-management/overview]
- https://langfuse.com/docs/prompt-management/features/a-b-testing]
- https://langfuse.com/docs/prompt-management/features/agentic-access]：
- https://langfuse.com/docs/prompt-management/features/caching
- https://langfuse.com/docs/prompt-management/features/caching]
- https://langfuse.com/docs/prompt-management/features/composability]
- https://langfuse.com/docs/prompt-management/features/config]
- https://langfuse.com/docs/prompt-management/features/folders]
- https://langfuse.com/docs/prompt-management/features/github-integration]
- https://langfuse.com/docs/prompt-management/features/guaranteed-availability]
- https://langfuse.com/docs/prompt-management/features/link-to-traces]
- https://langfuse.com/docs/prompt-management/features/message-placeholders]
- https://langfuse.com/docs/prompt-management/features/n8n-node]
- https://langfuse.com/docs/prompt-management/features/playground]
- https://langfuse.com/docs/prompt-management/features/prompt-version-control
- https://langfuse.com/docs/prompt-management/features/prompt-version-control#label-resolution]
- https://langfuse.com/docs/prompt-management/features/prompt-version-control#protected-prompt-labels
- https://langfuse.com/docs/prompt-management/features/prompt-version-control#protected-prompt-labels]
- https://langfuse.com/docs/prompt-management/features/prompt-version-control]
- https://langfuse.com/docs/prompt-management/features/variables]
- https://langfuse.com/docs/prompt-management/features/webhooks-slack-integrations]
- https://langfuse.com/docs/prompt-management/get-started]
- https://langfuse.com/docs/prompt-management/overview]
- https://langfuse.com/docs/skill-management/get-started
- https://langfuse.com/docs/skill-management/get-started]
- https://langfuse.com/docs/skill-management/overview#limits]
- https://langfuse.com/docs/skill-management/overview]
- https://langfuse.com/docs/skill-management/tracing]
- https://langfuse.com/docs/skill-management/version-control]
- https://langfuse.com/docs/v4
- https://langfuse.com/enterprise
- https://langfuse.com/faq/all/ai-gateway-pricing
- https://langfuse.com/faq/all/api-limits
- https://langfuse.com/faq/all/api-limits（ldocs:content/faq/all/api-limits.mdx）
- https://langfuse.com/faq/all/dashboard-changes-in-v4
- https://langfuse.com/faq/all/data-access-vs-data-retention
- https://langfuse.com/faq/all/deprecated-api-migration
- https://langfuse.com/faq/all/deprecated-api-migration#endpoints
- https://langfuse.com/faq/all/deprecated-api-migration#ingestion
- https://langfuse.com/faq/all/deprecated-api-migration#ingestion-sdk-methods
- https://langfuse.com/faq/all/deprecated-api-migration#quick-reference
- https://langfuse.com/faq/all/deprecated-api-migration#upgrade-sdk
- https://langfuse.com/faq/all/deprecated-api-migration（ldocs:content/faq/all/deprecated-api-migration.mdx）
- https://langfuse.com/faq/all/opentelemetry-logs-metrics-span-links
- https://langfuse.com/faq/all/tracing-data-updates
- https://langfuse.com/faq/all/tracing-data-updates#enriching-data
- https://langfuse.com/faq/all/tracing-data-updates#traces-and-observations
- https://langfuse.com/faq/all/tracing-data-updates#updating-scores
- https://langfuse.com/handbook/chapters/open-source
- https://langfuse.com/handbook/chapters/open-source（
- https://langfuse.com/integrations
- https://langfuse.com/integrations/native/opentelemetry
- https://langfuse.com/integrations/native/opentelemetry#export-from-opentelemetry-collector
- https://langfuse.com/integrations/native/opentelemetry#filtering-spans-sent-to-langfuse
- https://langfuse.com/integrations/native/opentelemetry#ingestion-transformations
- https://langfuse.com/integrations/native/opentelemetry#instrumentation-libraries
- https://langfuse.com/integrations/native/opentelemetry#metadata-mapping
- https://langfuse.com/integrations/native/opentelemetry#observation-level-attributes
- https://langfuse.com/integrations/native/opentelemetry#opentelemetry-endpoint
- https://langfuse.com/integrations/native/opentelemetry#propagating-attributes
- https://langfuse.com/integrations/native/opentelemetry#property-mapping
- https://langfuse.com/integrations/native/opentelemetry#real-time-ingestion
- https://langfuse.com/integrations/native/opentelemetry#recommended-use-opentelemetry-baggage-for-propagation
- https://langfuse.com/integrations/native/opentelemetry#trace-level-attributes
- https://langfuse.com/integrations/native/opentelemetry#troubleshooting
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#map-legacy-events-to-otel-spans
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#move-trace-input-and-output
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#propagate-trace-context-to-observations
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#v4-ready-ingestion-checklist
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4#validate-before-cutover
- https://langfuse.com/integrations/native/opentelemetry/migration-to-v4）
- https://langfuse.com/integrations/native/opentelemetry）
- https://langfuse.com/integrations/native/opentelemetry）：
- https://langfuse.com/llms-changelog.txt
- https://langfuse.com/llms-docs.txt
- https://langfuse.com/llms-integrations.txt
- https://langfuse.com/llms.txt
- https://langfuse.com/openapi.yml
- https://langfuse.com/openapi.yml）
- https://langfuse.com/press/press
- https://langfuse.com/pricing
- https://langfuse.com/pricing#discounts）
- https://langfuse.com/pricing-self-host（ldocs:components/home/pricing/PricingTable.tsx
- https://langfuse.com/pricing.md
- https://langfuse.com/pricing]
- https://langfuse.com/pricing（Groundlane
- https://langfuse.com/pricing（PricingTable.tsx
- https://langfuse.com/pricing（PricingTable.tsx）
- https://langfuse.com/pricing（ldocs:components/home/pricing/PricingTable.tsx
- https://langfuse.com/pricing（ldocs:components/home/pricing/PricingTable.tsx）
- https://langfuse.com/security/encryption
- https://langfuse.com/self-hosting
- https://langfuse.com/self-hosting/configuration/ai-gateway
- https://langfuse.com/self-hosting/configuration/encryption
- https://langfuse.com/self-hosting/configuration/fips-mode
- https://langfuse.com/self-hosting/configuration/halo
- https://langfuse.com/self-hosting/configuration/scaling
- https://langfuse.com/self-hosting/deployment/aws
- https://langfuse.com/self-hosting/deployment/azure
- https://langfuse.com/self-hosting/deployment/docker-compose
- https://langfuse.com/self-hosting/deployment/gcp
- https://langfuse.com/self-hosting/deployment/kubernetes-helm
- https://langfuse.com/self-hosting/license-key
- https://langfuse.com/self-hosting/security/authentication-and-sso
- https://langfuse.com/self-hosting/security/data-masking
- https://langfuse.com/self-hosting/upgrade/upgrade-guides/upgrade-v3-to-v4（ldocs:content/self-hosting/upgrade/upgrade-guides/upgrade-v3-to-v4.mdx）
- https://langfuse.com/self-hosting/upgrade/versioning（OSS
- https://langfuse.com/self-hosting（ldocs:content/self-hosting/index.mdx
- https://langfuse.com/sitemap-0.xml
- https://langfuse.com/sitemap.xml
- https://mcp.reference.langfuse.com
- https://rangoon.ai/insights/archive-clickhouse-langfuse-acquisition-january-2026
- https://us.cloud.langfuse.com
- https://www.startupsacquired.com/deals/clickhouse-acquires-langfuse
