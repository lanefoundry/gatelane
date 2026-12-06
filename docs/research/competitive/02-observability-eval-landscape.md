# LLM / agent 可觀測性與 eval 平台競品（Langfuse 以外）

- 研究日期：2026-12-06
- 範圍：15 個開源（或 SDK 開源）專案、10 個商業產品。另外驗證 gatelane 的差異化主張（docs/positioning.md 的 promotion-on-backtest-delta），並整理 OpenTelemetry GenAI semantic conventions 的最新狀態。Langfuse 本身不在範圍內，只在需要時拿來對照。
- 方法：
  - GitHub 數據（stars、license、最新 release）在 2026-12-06 用 `gh api repos/<owner>/<repo>` 與 `/releases/latest` 取得。
  - 其他事實來自官方文件與官網，查證時 Groundlane MCP 回 502，改用 Exa、Tavily、jina。
  - 標記：〔docs〕＝官方文件；〔行銷〕＝官方 blog、landing、新聞稿；〔第三方〕＝非官方來源。查不到的寫「未查證」，推論寫「推論」。
- gatelane 現況依本 repo 2026-12-06 的程式碼判斷（`apps/worker/src/*`、`packages/*`），不依 README 的敘述。

---

## TL;DR

1. **差異化主張大致仍成立，但現在的寫法有三處會被反例打穿，必須收窄。**
   - 沒有任何產品在同一個 primitive 裡同時做到這四步：凍結的正式流量切片 replay、對 baseline 判定正向 Δ≥X、自動切流量或自動 rollback、產出簽章 promotion report。
   - 但以下三種說法不成立：
     - 「沒人依 LLM 指標自動 rollback」：LaunchDarkly AI Configs Guarded Rollouts（2025-07）與 GrowthBook Safe Rollouts 都已出貨。
     - 「沒人對 production replay 出簽章報告」：Pramana 有 hash-chained、簽章匯出加 replay CI gate。
     - 「沒人做 Δ-vs-baseline CI gate 加簽章報告」：toolkit-eval-harness（OSS，PyPI 1.0）有 paired bootstrap CI gate 與 in-toto Statement 報告。
2. **positioning.md 與 README 的「backtest」段已經過時。**
   - Datadog 不再只有「單筆 trace replay」，已有 Online Experiments（live 流量 A/B）與 Prompt Guarded Rollout（Preview，偵測到退步會自動暫停，但不會自動 rollback）。
   - Arize 官方有「Drift detection with auto-rollback」與「No manual approvals」的 Airflow 範例 DAG，雖然是使用者自己營運的範例，不是平台功能。
   - LangSmith Engine 會把 production run 拿到 preview deployment 上 replay，用來驗證修正。
3. **2026 是併購年，市場格局表要更新。**
   - Arize 被 Dynatrace 收購（2026-10-01 完成），不再是「Independent」。
   - Galileo 被 Cisco 收購（2026-05-22），併入後改名 Splunk Agent Observability。
   - HoneyHive 與 Elastic 簽約收購（2026-11-19，尚未交割）。
   - Traceloop 被 ServiceNow 收購（2026-03）。
   - Helicone 先被 Mintlify 收購（2026-03），之後轉給 Experiential Labs（2026-11/12）。
   - W&B 併入 CoreWeave Forge（2026-09-30）。
   - promptfoo 的 OpenAI 收購至今沒有公開確認交割。
   - 已關閉或退場的：Humanloop（2025-09-08 關閉）、Patronus 評測平台（已退役）、Evidently Cloud（約 2026-05 關閉）、Vellum（轉型後關閉託管服務）、Lunary 開源 repo（404）、OpenAI Evals API（2026-11-30 關閉）。
4. **Langfuse 能力已是業界基本盤。** 線上 LLM-as-judge（含 filter 與 sampling）、annotation queue、trace 轉 dataset、prompt 版本加 label、playground 單筆 replay，這些主流產品幾乎都有（Opik、Phoenix/AX、LangSmith、Braintrust、Datadog、Confident AI、Maxim、HoneyHive、Galileo）。gatelane 的 P3–P5 只是補齊基本盤，不構成差異化。
5. **OTel GenAI semconv 2026 年有結構性變化。**
   - 2026-06（主 repo v1.42.0）`gen_ai.*` 整套搬到新 repo `open-telemetry/semantic-conventions-genai`，2026-11-21 發第一版 v0.1.0。
   - 所有內容仍是 Development，沒有任何部分 stable。
   - 新增 `plan`、`retrieval`、memory、A2A 等 span，`invoke_workflow` 併進 `invoke_agent`。
   - `gen_ai.client.inference.operation.details` event 從 opt-in 改為 recommended。
   - `gen_ai.evaluation.result` event 可以直接對應 gatelane 的 score。
6. **gatelane 現有實作有三個缺口要在對外宣稱前補上。**
   - 報告簽章是 HMAC-SHA256（對稱金鑰，`packages/gatelane-engine/src/sign.ts`），第三方無法獨立驗證，弱於 Pramana 與 in-toto/Sigstore 的作法。
   - canary 的 `traffic_percent` 只在 D1 記錄狀態，沒有任何 gateway 或 feature flag 會讀它，「route 100% of traffic」目前不是真的切流量。
   - auto-rollback 只看單一 `metric_drop`，沒有統計檢定，也沒有正向 Δ 才 promote 的規則。
7. **最實際的差異化方向**：把 live guarded rollout 那一段接到現成工具（LaunchDarkly、GrowthBook、Statsig、Datadog Feature Flags 或 gateway weight），gatelane 專注做 rollout 之前那段「凍結切片 + 紅隊 dataset 的正向 Δ 判定 + 可公開驗證的簽章報告」，以及 rollout 之後的自動決策寫回。

---

## 總覽表

GitHub 數據為 2026-12-06 `gh api` 實測。定價只列公開價格，來源見各產品筆記。

| 名稱 | 類型 | License | Stars | 最新 release（日期） | 定價摘要 | 核心能力 / 2026 狀態 |
|---|---|---|---|---|---|---|
| Arize Phoenix | OSS（source-available）＋商業 AX | Elastic License 2.0 | 12,552 | arize-phoenix-v22.1.0（2026-11-26） | 自架免費、無 feature gate；AX 見下 | OTel/OpenInference tracing、experiments、span replay；Arize 已被 Dynatrace 收購 |
| Opik（Comet） | OSS ＋ cloud | Apache-2.0 | 23,572 | 2.4.7（2026-12-04） | Free Cloud 25k spans；Pro $19/月 | 線上 rules、annotation queue、prompt library、Agent Playground；仍獨立 |
| Helicone | OSS ＋ cloud | Apache-2.0 | 6,304 | v2025.08.21-1（2025-08-21）；最後 push 2026-11-26 | Hobby 免費；Pro $79/月；Team $799/月 | proxy 式 logging 與 gateway，maintenance mode；Mintlify → Experiential Labs |
| OpenLLMetry / Traceloop | OSS SDK ＋ 商業平台 | Apache-2.0 | 7,568 | 0.63.1（2026-11-16） | Traceloop Free 50k spans/月 | OTel instrumentation；Traceloop 被 ServiceNow 收購 |
| Lunary | 原 OSS，現為閉源商業 | repo 404 | — | — | Team $20/user/月，新 workspace 無免費方案 | 主 repo 最晚 2025-12 已 404；官網仍在販售 |
| Laminar（lmnr） | OSS ＋ cloud | Apache-2.0 | 3,554 | v0.3.5（2026-11-27） | Free / Starter $30 / Pro $150（第三方轉錄，資料互相矛盾） | agent tracing、Signals、labeling queue、debugger |
| MLflow（GenAI） | OSS（Databricks 主導） | Apache-2.0 | 29,098 | v3.18.0（2026-11-04） | OSS 免費；託管走 Databricks 計價 | tracing、自動評分、prompt registry、LoggedModel |
| W&B Weave | SDK OSS ＋ 商業 | Apache-2.0 | 1,153 | v0.54.1（2026-11-05） | Free 1 GB；Pro 起 $60/月 | 已併入 CoreWeave Forge，新產品 Agent Lens（preview） |
| Agenta | OSS（MIT，ee/ 另授權）＋ cloud | MIT ＋ ee | 4,967 | v0.133.1（2026-12-05） | Hobby $0 / Starter $29 / Business $299 | 2026-07 轉型為 agent workspace |
| promptfoo | OSS | MIT | 28,043 | 0.127.0（2026-12-02） | Community 免費；Enterprise 客製 | config-as-code eval 與 red team；OpenAI 收購交割未確認 |
| DeepEval / Confident AI | OSS 框架 ＋ 商業平台 | Apache-2.0 | 19,915 | GitHub：python-v4.2.4（2026-09-22）；PyPI 4.3.7（2026-12-01） | Free；Starter $200/月；Team $2,000/月 | pytest 式 eval、PR Eval Gate、online evals |
| Ragas | OSS library | Apache-2.0 | 16,548（repo 已移到 vibrantlabsai） | v0.4.4（2026-11-14） | 免費；託管平台仍在 waitlist | RAG / agent 指標，沒有 tracing |
| OpenLIT | OSS ＋ 自架 Enterprise | Apache-2.0 | 3,136 | openlit-2.2.0（2026-11-19） | OSS $0；Enterprise 洽詢 | OTel-native，含排程 auto evaluation、guardrails |
| Pydantic Logfire | SDK OSS ＋ 商業後端 | MIT（SDK） | 4,578 | v6.2.0（2026-12-05） | Personal 免費；Team $49；Growth $249 | 全端 OTel 加 evals；managed variables 支援 canary 百分比與 label rollback |
| Evidently | OSS ＋（已關閉的）Cloud | Apache-2.0 | 8,100 | v0.7.23（2026-09-11） | OSS 免費；Cloud 已關閉 | ML 與 LLM 評估、test suites |
| LangSmith | 商業 | 閉源 | — | — | Developer $0；Plus $39/seat/月 | 全功能；backtesting 教學、Engine；Series C 估值 $3B |
| Braintrust | 商業 | 閉源 | — | — | Starter $0；Pro $249/月 | eval 為主、Loop agent、eval-action；Series B 估值 $800M |
| Arize AX | 商業 | 閉源 | — | — | Free $0；Pro $50/月 | online eval、Signal、Airflow gate operators；Dynatrace 旗下 |
| Datadog Agent Observability | 商業（SaaS） | 閉源 | — | — | Free 40k LLM spans；Pro 起 $160/月 | Online Experiments、Guarded Rollout（Preview）、Prompt Management |
| Galileo（Splunk Agent Observability） | 商業 | 閉源 | — | — | 洽業務（按 spans 加 Luna tokens） | Luna judge、Agent Control；Cisco 收購 |
| Maxim AI | 商業（gateway Bifrost 開源） | 閉源 | — | — | Developer 免費；$29 / $49 per seat/月 | simulation、online evals、條件式 prompt deployment |
| HoneyHive | 商業 | 閉源 | — | — | Developer 免費；Enterprise 客製 | CI regression gate 最完整；Elastic 簽約收購 |
| Vellum | 商業（已轉型） | 閉源 | — | — | 現為個人助理方案 | Release Promote/Revert 加 Protected tags；不建議當活躍競品 |
| Patronus AI | 商業（評測平台已退役） | — | — | — | 不適用 | 改做 RL 環境 |
| Humanloop | 商業（已關閉） | — | — | — | 不適用 | 2025-08 團隊被 Anthropic acqui-hire；2025-09-08 關閉 |
| （對照）Langfuse | OSS ＋ cloud | MIT ＋ ee（gh 回報 NOASSERTION） | 38,253 | v4.94.0（2026-12-04） | — | ClickHouse 旗下 |

---

## 逐一產品筆記

### 開源

#### Arize Phoenix
- **定位**：以 OTel 加 OpenInference 為基礎的 tracing、eval、experiments 平台。〔docs〕https://arize.com/docs/phoenix
- **所有權**：Dynatrace 於 2026-10-01 完成收購 Arize。官方聲明「Arize AX 和 Dynatrace platform 維持獨立販售，Phoenix 繼續開源」。〔行銷〕https://www.dynatrace.com/news/blog/dynatrace-completes-acquisition-of-arize 。交易金額 $915M 出自二手來源，未查證。
- **資料模型**：span → trace → session（以 `session.id` 歸組），依 project 分組。annotation 可以掛在 span、document、trace、session 上。〔docs〕https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/signals
- **OTel**：
  - 接收 OTLP（gRPC 與 HTTP）。
  - 15.10.0（2026-05-15）起，收到的 `gen_ai.*` 會自動轉成 OpenInference。〔docs〕https://arize.com/docs/phoenix/release-notes/05-2026/05-15-2026-otel-semconv-conversion
  - OpenInference instrumentation 可以輸出到任何 OTel backend。
- **線上評分**：server-side evaluator 是掛在 dataset 上，在跑 experiment 或 Playground 時評分。對 production trace 持續評分要自己排程；官方比較頁說持續監控屬於 AX。〔docs〕https://arize.com/docs/phoenix/evaluation/server-evals/overview
- **其他功能**：有 human annotation（span、trace、session）；獨立的 annotation queue 未查證。有 datasets、experiments、prompt 管理、Playground、Span Replay。
- **CI**：官方 GitHub Actions 範例用平均分數決定 exit code。〔docs〕https://arize.com/docs/ax/improve/ci-cd-for-automated-experiments
- **Self-host**：免費、文件寫「no feature gates」。License 是 ELv2，屬 source-available，不是 OSI 開源。
- **Backtest 與 gate**：Span Replay 是單筆、手動的重放。沒找到批次正式流量 backtest，也沒找到自動 promote 或 rollback。

#### Opik（Comet）
- **Opik 2.0 以 project 為中心**：dataset、prompt、experiment、rule、alert 都改成 project scope。資料模型是 trace / span / thread。〔docs〕https://www.comet.com/docs/opik/latest/opik-v2-upgrade
- **OTel**：OTLP ingest 同時支援 GenAI semconv 與 OpenInference，`gen_ai.conversation.id` 會歸成 thread。〔docs〕https://www.comet.com/docs/opik/integrations/opentelemetry
- **線上評分**：Online Evaluation rules，scope 可選 trace、thread、span，可設 filter 和 sampling。評分方式有 LLM judge、decision model、Python code。〔docs〕https://www.comet.com/docs/opik/production/online-evaluation/rules
- **Annotation Queues**：可設自動化規則把低分 trace 送進 queue，標註結果可用來 align judge。〔docs〕https://www.comet.com/docs/opik/evaluation/annotation_queues
- **其他功能**：有 Datasets、experiments、Prompt Library、Agent Playground、Test Suites。CI 走 PyTest 整合。〔repo〕https://github.com/comet-ml/opik
- **Self-host 與定價**：Apache-2.0 可完整自架。Free Cloud 25k spans/月；Pro $19/月含 100k spans。〔官方定價〕https://www.comet.com/site/pricing/
- **Backtest 與 gate**：沒找到。

#### Helicone
- **所有權時間線**：
  1. 2026-03-03 Mintlify 收購，進入 maintenance mode。〔行銷〕https://www.mintlify.com/blog/mintlify-acquires-helicone
  2. 2026-10 起官網 banner 改為「no longer part of Mintlify」。
  3. 之後 banner 改為「now part of Experiential Labs」。Experiential 官方 blog 也確認收購，表示會維持既有客戶的服務。〔行銷〕https://www.experientiallabs.ai/blog/observability-and-helicone
  4. repo commit cfddabd（2026-11-12）加入了收購公告。Mintlify 怎麼轉手給 Experiential，雙方都沒說明，未查證。
- **功能**：
  - 資料模型以 request log 為主，加上 sessions、users、properties、HQL 查詢語言。
  - OTel 走 OpenLLMetry 做 async logging。〔docs〕https://docs.helicone.ai/getting-started/integration-method/openllmetry
  - 官方明說「not an evaluation framework」，只提供 Scores API 接收外部結果。〔docs〕https://docs.helicone.ai/features/advanced-usage/scores
  - Experiments 已於 2025-09 下架。〔docs〕https://docs.helicone.ai/features/experiments
- **定價**：Hobby 免費；Pro $79/月；Team $799/月。〔官方定價〕https://www.helicone.ai/pricing
- **Backtest 與 gate**：沒找到。gateway 的 fallback 是 provider 層級的容錯，不是版本 rollback。

#### OpenLLMetry / Traceloop
- **收購**：2026-03-02 Traceloop 宣布加入 ServiceNow，技術併入 AI Control Tower；OpenLLMetry 維持 Apache-2.0。〔媒體〕https://www.calcalistech.com/ctechnews/article/sjghwiqf11e
- **OTel**：純 OTel。2026 年起 model-call instrumentation 改輸出 `gen_ai.*`，decorator 仍用 `traceloop.*` 屬性。〔第三方〕https://laminar.sh/article/opentelemetry-genai-semantic-conventions
- **線上評分**：Traceloop 平台有 Monitors（對 span 跑 evaluator）。〔docs〕https://traceloop.com/docs/llms.txt
- **Prompt Registry**：有 Development → Staging → Production 三個環境，必須依序部署，屬於手動閘門。〔docs〕https://www.traceloop.com/docs/prompts/registry
- **CI**：GitHub App 在 PR 上跑 experiment，結果以 PR comment 回貼。〔docs〕https://www.traceloop.com/docs/integrations/github
- **定價**：Free 50k spans/月。官方定價頁的 seat 數前後矛盾（方案卡寫最多 5 人，FAQ 寫不限）。〔官方定價〕https://www.traceloop.com/pricing
- **Backtest 與 gate**：自動 backtest、promote、rollback 都沒找到。

#### Lunary
- **開源狀態**：主 repo `lunary-ai/lunary` 用 `gh api` 查回 404，`lunary-py` 已 archived。最早的公開記錄是 2025-12-11。〔第三方〕https://jimmysong.io/blog/ai-project-lunary-404
- **商業狀態**：官網仍在營運。Team 方案 $20/user/月，新 workspace 要先付費，self-host 只在 Enterprise。〔官方定價〕https://lunary.ai/pricing
- **未查證**：有沒有被收購或改名查不到；轉成閉源是推論。
- **功能**：有 human reviews、prompt templates、playground。OTel 支援與 CI 都沒找到。

#### Laminar（lmnr）
- **融資**：2026-03 拿到 $3M seed。〔媒體〕https://www.finsmes.com/2026/03/laminar-raises-3m-in-seed-funding.html
- **OTel**：OTLP 支援 gRPC、HTTP/proto、HTTP/json，會解析 GenAI semconv 與 `traceloop.*`，不收 metrics。〔行銷〕https://laminar.sh/article/best-llm-tracing-tools
- **線上評分**：changelog 寫「Online evaluators are removed」，改由 Signals 取代。Signals 用 prompt 加 JSON schema 評估 trace，可回填歷史；self-host 要 enterprise license。〔docs〕https://laminar.sh/docs/changelog
- **其他功能**：有 Labeling queues、datasets、compare runs、span replay playground。Debugger 可以從 checkpoint 重跑 agent。〔docs〕https://laminar.sh/docs/overview
- **CI**：`lmnr-cli eval run`，CI 依 exit code 判斷。〔docs〕https://laminar.sh/docs/agent-evaluations/running-evals
- **Backtest 與 gate**：只有單筆 replay 和 CI exit code，沒找到批次 backtest 或自動 promote。

#### OpenLIT
- **定位**：OTel-native，近期自稱「Agent Harness Engineering Platform」，用 ClickHouse 儲存。〔官網〕https://openlit.io
- **OTel**：SDK 可以輸出到任何 OTLP backend，也接收 OTLP。GenAI semconv 遵循細節未查證。〔官方〕https://www.openlit.io/pricing
- **線上評分**：對 production trace 做 LLM-as-judge，內建 11 種 evaluator，Auto Evaluation 依排程加 sampling 執行。〔docs〕https://docs.openlit.io/latest/openlit/evaluations/overview
- **其他功能**：Manual Feedback、Prompt Hub、OpenGround（模型比較）、SDK 內建 guardrails。
- **Enterprise 版**：也是 self-host，用簽章 license 解鎖 RBAC、audit logs、alerts 等。〔官方〕https://openlit.io/enterprise
- **Backtest 與 gate**：只有 SDK 層的 quality gate，沒找到 backtest 或自動 promote。

#### Pydantic Logfire
- **定位**：全端 OTel observability（不限 LLM）加 evals 加 managed variables。〔行銷〕https://pydantic.dev/logfire
- **OTel**：接收 OTLP（traces、logs、metrics），SDK 可以輸出到任何 OTLP backend。
- **線上評分**：用和 offline 相同的 `Evaluator` 類別，對抽樣的正式流量評分。〔docs〕https://pydantic.dev/docs/logfire/evaluate/overview
- **Compare runs**：逐 case 比較 candidate 和 baseline。〔docs〕https://pydantic.dev/docs/logfire/cookbook/evaluate-an-agent
- **Managed Variables**：有 immutable 版本和可移動的 label。文件原文：「Point a `canary` label at a new version with 5% of traffic, watch the metrics, then move `production`」、「Instant rollback ... move the label back」。〔docs〕https://pydantic.dev/docs/logfire/manage/managed-variables
  - 判讀：promote 和 rollback 都是人工移 label，沒有依分數自動執行。
- **Self-host 與定價**：self-host 只有 Enterprise。Personal 免費（10M records）；Team $49/月；Growth $249/月。〔官方定價〕https://pydantic.dev/pricing

#### MLflow（GenAI）
- **資料模型**：Trace / Span、Assessment（Feedback / Expectation）、LoggedModel（app 版本）、Evaluation Dataset、Labeling Session。〔docs〕https://mlflow.org/docs/latest/genai/data-model
- **OTel**：
  - server 開放 OTLP `/v1/traces`。
  - 可雙寫（`MLFLOW_TRACE_ENABLE_OTLP_DUAL_EXPORT`）。
  - 3.11 起可用 GenAI semconv 格式輸出（`MLFLOW_ENABLE_OTEL_GENAI_SEMCONV`）。〔docs〕https://mlflow.org/docs/latest/genai/tracing/opentelemetry/genai-semconv
- **線上評分**：Automatic Evaluation 在 trace 寫入時跑 judge，可設 sampling 與 filter，可以 session 為單位評分。〔docs〕https://mlflow.org/docs/latest/genai/eval-monitor/automatic-evaluations.md
- **人工標註**：Labeling Session 與 Review App 只在 Databricks 上有。
- **Datasets 與 experiments**：traces 可轉成 dataset，再用 `mlflow.genai.evaluate` 比較版本。〔docs〕https://mlflow.org/docs/latest/genai/datasets/end-to-end-workflow/
- **Gate**：Databricks「deployment jobs」（Public Preview）流程是 eval → approval → deploy。進階範例寫了「deploy the model to 1%, … 10%, … decide whether to proceed or rollback」，但這是使用者自己用 Lakeflow Jobs 組的，不是內建功能。〔docs〕https://docs.databricks.com/aws/en/mlflow/deployment-job

#### W&B Weave
- **所有權**：CoreWeave 於 2025-05 收購 W&B。2026-09-30 推出 CoreWeave Forge 與 Agent Lens（preview）。〔行銷〕https://investors.coreweave.com/news/news-details/2026/CoreWeave-Forge-Launches-Turning-the-AI-Loop-Production-Run-Into-a-Better-Model-and-Agent/default.aspx
- **OTel**：
  - 有 `/otel/v1/traces` 與新的 `/agents/otel/v1/traces` 兩個 endpoint。
  - 能解析 `gen_ai.*`、OpenInference、Traceloop、Langfuse 等屬性。
  - Agents view 只吃 GenAI semconv。〔docs〕https://docs.coreweave.com/products/wandb/weave/guides/tracking/otel
- **其他功能**：Monitors（線上 judge）、annotation queues、evaluations、prompt 版本、playground。
- **Self-host**：只有 Self-Managed（需要 license）。
- **定價**：Free 1 GB；Pro 起 $60/月。〔官方定價〕https://wandb.ai/site/pricing/
- **Release gate**：Agent Lens 是行銷層級的說法，原文「a practical release gate ... promote a change only after the new agent performs better on real production cases」。沒有提到自動 rollback。〔行銷〕https://coreweave.com/blog/automate-agent-observability-and-improvement-with-coreweave-agent-lens

#### Agenta
- **轉型**：2026-07-21（v0.105.7）轉型為「workspace for building agents」。〔docs〕https://agenta.ai/docs/changelog/agenta-is-now-a-workspace-for-building-agents
- **轉型前的 LLMOps 能力**：轉型後是否持續維護未查證。
  - OTLP 只收 HTTP/protobuf。
  - Online Evaluation（2025-11）。〔docs〕https://agenta.ai/docs/changelog/online-evaluation
  - Annotation Queues（2026-05）。
  - Playground 與 prompt 版本管理。
- **License**：主體 MIT，ee/ 目錄另授權（`gh api` 讀 LICENSE 查證）。
- **定價**：Hobby $0、Starter $29/月、Business $299/月。〔官方〕https://agenta.ai/pricing
- **Backtest 與 gate**：沒找到。

#### promptfoo（eval 面）
- **收購**：OpenAI 於 2026-03-09 宣布收購，承諾「remain open source under the current license」。〔官方〕https://openai.com/index/openai-to-acquire-promptfoo/
  - 交割是否完成未查證。2026-12 官網 footer 仍是「© 2026 Promptfoo, Inc.」。
  - OpenAI Evals API 關閉公告寫「Migrate to Promptfoo」。〔docs〕https://developers.openai.com/api/docs/guides/evals
- **OTel**：eval 期間內建 OTLP receiver，每個 test case 一個 trace，可做 trace-aware assertions。〔docs〕https://www.promptfoo.dev/docs/tracing/
- **CI**：
  - `promptfoo-action` 會發 PR comment，可設 `fail-on-threshold`。
  - 兩份官方文件互相矛盾：README 寫「evaluates only the current checkout; it does not run separate base and head evaluations」，guide 頁卻寫會做 before vs after 比較。〔repo〕https://github.com/promptfoo/promptfoo-action
- **線上評分**：只有 Enterprise 的 Continuous monitoring。〔官方定價〕https://www.promptfoo.dev/pricing/

#### DeepEval / Confident AI
- **定位與 OTel**：DeepEval 是 pytest 風格的 eval 框架。Confident AI 平台的 tracing 是 OTel-native，收 OTLP/HTTP，不收 gRPC，會讀 `gen_ai.*`、OpenInference、OpenLLMetry 屬性。〔docs〕https://www.confident-ai.com/docs/integrations/opentelemetry
- **線上評分**：可設 sampling 與 filter，只跑 referenceless 指標。〔docs〕https://www.confident-ai.com/docs/llm-tracing/online-evals
- **其他功能**：Annotation queues、prompt 版本。
- **PR Eval Gate**：在 pinned dataset 上跑，跟 base branch 比，依 regression tolerance 決定 check-run 是 pass、fail 或 neutral。〔docs〕https://www.confident-ai.com/docs/settings/project/integrations/pr-eval-gate
- **反對 replay 的立場**：官方知識庫反對「replaying last month's transcripts」做多輪回歸，主張改用模擬對話。〔行銷〕https://www.confident-ai.com/knowledge-base/guides/llm-regression-testing
  - 這跟 gatelane 的 replay 主張直接衝突，值得準備回應（推論）。
- **定價**：Free；Starter $200/月；Team $2,000/月。〔官方定價〕https://www.confident-ai.com/pricing

#### Ragas
- **定位**：指標與 `@experiment` library，沒有 trace 或 session 模型。
- **版本**：0.4.4 修了 CVE-2026-6587（SSRF）。〔repo〕https://github.com/vibrantlabsai/ragas/releases
- **託管平台**：仍在 waitlist。〔行銷〕https://beta.app.ragas.io/
- **OTel、線上評分、CI**：都沒有找到。

#### Evidently
- **Cloud 已關閉**：官方文件原文「Evidently Cloud is no longer available as a SaaS product」。〔docs〕https://docs.evidentlyai.com/faq/oss_vs_cloud
- **Tracing**：Tracely（以 OTel 為基礎）。〔docs〕https://docs.evidentlyai.com/docs/platform/tracing_setup
- **線上評分**：OSS 只有 batch monitoring，scheduled evals 屬於商業版。〔docs〕https://docs.evidentlyai.com/docs/platform/monitoring_overview
- **CI**：Test Suites 有 Pass/Fail 條件，官方 GitHub Action 未查證。

### 商業

#### LangSmith（LangChain）
- **融資與改版**：
  - 2025-10 Series B $125M（估值 $1.25B），LangGraph Platform 改名 LangSmith Deployment。
  - 2026-11-13 Series C $300M（估值 $3B）。〔行銷〕https://www.langchain.com/blog/series-c
  - 2026-11 改版，以 agent record 為核心物件，environments 掛在同一個 agent 下。
- **資料模型**：run、trace、thread、project。〔docs〕https://docs.langchain.com/langsmith/evaluation-concepts
- **OTel**：接收 OTLP，會 map `gen_ai.*`。輸出 OTLP 未查證。〔docs〕https://docs.langchain.com/langsmith/trace-with-opentelemetry
- **其他功能**：
  - online evaluators。
  - annotation queues，含 single-run 與 pairwise 兩種。〔docs〕https://docs.langchain.com/langsmith/annotation-queues
  - Prompt Hub、Playground。
  - pytest、Vitest、Jest 整合。〔docs〕https://docs.langchain.com/langsmith/pytest
- **Self-host**：只有 Enterprise add-on。
- **定價**：Developer $0；Plus $39/seat/月。〔官方定價〕https://www.langchain.com/pricing
- **Backtest 與 gate**：
  - 官方 backtest 教學：從 production 抽 run 轉成 dataset，再跑新版本比較。屬手動或腳本驅動。〔docs〕https://docs.langchain.com/langsmith/run-backtests-new-agent
  - CI/CD 範例包含「quality-gated production releases using the Control Plane API」，但 gate 要自己在 CI 裡寫。〔docs〕https://docs.langchain.com/langsmith/cicd-pipeline-example
  - Engine 的 changelog 寫「Issue validation now replays each source run against its fix preview deployment」。合併仍由人決定。〔docs〕https://docs.langchain.com/langsmith/changelog
  - rollback 只在部署失敗時提供，而且是手動的。canary 和流量切分沒找到。

#### Braintrust
- **融資**：2026-02-17 Series B $80M，post-money 估值 $800M。〔行銷〕https://www.braintrust.dev/blog/announcing-series-b
- **OTel**：接收 OTLP traces 與 logs。官方文件寫「implements the OpenTelemetry GenAI semantic conventions」，`gen_ai.evaluation.result` 會轉成 scores。〔docs〕https://docs.braintrust.dev/integrations/sdk-integrations/opentelemetry/attributes
- **其他功能**：
  - Online scoring rules（span、trace、group 三種 scope）。〔docs〕https://docs.braintrust.dev/evaluate/score-online
  - Human review。
  - prompt 版本，可指派到 environments（Pro 以上）。〔docs〕https://docs.braintrust.dev/deploy/environments
  - Loop agent：能分析 logs、開 PR。〔docs〕https://docs.braintrust.dev/loop
- **CI**：`eval-action` 會在 PR 留言，附 baseline 比較。但只有 eval 拋出例外時才讓 build 失敗；要依分數門檻擋 merge，得自己寫 Reporter。〔docs〕https://www.braintrust.dev/articles/llm-eval-pipeline-github-actions
- **Self-host**：BYOC 只有 Enterprise。
- **定價**：Pro $249/月。〔官方定價〕https://www.braintrust.dev/pricing
- **Backtest 與 gate**：
  - 行銷頁寫「Gate deployments」。
  - 實際的 rollback 是把 environment 重新指派到上一個 prompt 版本，屬手動；流量切分要靠使用者自己的 app。〔行銷〕https://www.braintrust.dev/articles/how-to-build-a-prompt-ci-cd-pipeline

#### Arize AX
- **與 Phoenix 的差異**：AX 有託管、Signal、Alyx、monitors 和 alerts、online eval tasks（可持續跑或 backfill）、Labeling queues。〔docs〕https://arize.com/docs/ax/evaluate/run-evals-on-traces
- **定價**：AX Free $0；Pro $50/月。〔官方定價〕https://arize.com/pricing
- **Replay**：可把 production span 載入 Playground 重跑。〔docs〕https://arize.com/docs/ax/prompts/prompt-playground/production-replay
- **Airflow provider（明確反例）**：
  - 內建 operators：`ArizeAxCompareExperimentsOperator(fail_on_regression=True)`、`ArizeAxPromotePromptOperator`、`ArizeAxCurateSpansToDatasetOperator`。〔docs〕https://arize.com/docs/ax/integrations/orchestration/airflow/airflow-provider
  - 範例 DAG「Drift detection with auto-rollback」與「only promotes when the gate passes. No manual approvals」。〔行銷〕https://arize.com/blog/from-production-traces-to-better-ai-agents-automating-the-llmops-feedback-loop/
  - 限制：這是使用者自己營運的範例，作用對象是 prompt label，比較基礎是 dataset experiment，不切流量，也沒有簽章。

#### Datadog Agent Observability（原 LLM Observability）
- **OTel**：
  - 原生吃 GenAI semconv 1.37+、OpenInference、OpenLLMetry，以及 Langfuse 的 OTel 屬性。
  - 不含 `gen_ai` 屬性的 span 會被丟掉。〔docs〕https://docs.datadoghq.com/llm_observability/instrument/otel_instrumentation.md
- **其他功能**：
  - 線上評分：custom LLM judge、code evaluators、managed evaluators。〔docs〕https://docs.datadoghq.com/llm_observability/investigate/evaluations.md
  - Annotation Queues 加 Automations（2026-03）。〔行銷〕https://www.datadoghq.com/blog/automations-annotation-queues/
  - Experiments SDK。
  - Prompt Management（2026-11）。〔行銷〕https://www.datadoghq.com/blog/agent-observability-prompt-management/
- **定價**：只算 LLM span，Free 40k/月；Pro 起 $160/月。〔官方〕https://www.datadoghq.com/products/ai/agent-observability/
- **Backtest 與 gate（最強的商業反例）**：
  - **Online Experiments**：「compare multiple versions of an LLM application or agent on live production traffic」，用 Feature Flags 分流，並做統計顯著性檢定。〔docs〕https://docs.datadoghq.com/llm_observability/improve/online_experiments.md
  - **Prompt Guarded Rollout（Preview）**：會自動增加曝光，偵測到退步時自動暫停。但文件也寫「A pause does not roll back the candidate」、「Choosing a winner does not deploy it automatically」、「Reaching full exposure does not prove that the candidate is better or safe」。〔docs〕https://docs.datadoghq.com/llm_observability/improve/online_experiments/prompt_experimentation.md
  - **Deployment Gates**：rules 只看 monitor 和 Watchdog，不含 LLM eval。〔docs〕https://docs.datadoghq.com/deployment_gates.md

#### Galileo（現名 Splunk Agent Observability）
- **收購**：Cisco 於 2026-05-22 完成收購。〔官方〕https://www.cisco.com/site/us/en/about/corporate-development/acquisitions/galileo/index.html 。2026-08-07 改名。〔docs〕https://docs.galileo.ai/release-notes
- **資料模型**：Project → Log stream（一個環境一條）→ Session → Trace → Span。
- **OTel**：接收 OTLP，支援 GenAI semconv 與 OpenInference，session 可從 `gen_ai.conversation.id` 解析。〔docs〕https://docs.galileo.ai/sdk-api/third-party-integrations/opentelemetry-and-openinference/integration-recommendations
- **其他功能**：
  - Luna 小模型 judge 做線上評分。
  - Annotation Queues（2026-08 GA）。
  - Agent Control（2026-03 開源的 runtime 政策）。
- **CI**：在 unit test 裡跑 experiment 再 assert。〔docs〕https://docs.galileo.ai/sdk-api/experiments/running-experiments-in-unit-tests
- **Backtest 與 gate**：沒找到。

#### Maxim AI
- **公司狀態**：仍獨立，強項是 simulation，另有開源 gateway Bifrost。
- **OTel**：OTLP ingest 支援 `gen_ai.*`（v1.39）、OpenInference、AI SDK 屬性。〔docs〕https://www.getmaxim.ai/docs/tracing/opentelemetry/ingesting-via-otlp
- **其他功能**：
  - 線上評分（session、trace、span 三層）。〔docs〕https://www.getmaxim.ai/docs/online-evals/overview
  - 人工標註，可邀外部專家且對方不需要 seat。
- **Prompt Deployment**：條件式規則。Bifrost Enterprise 另有依權重分流。〔docs〕https://www.getmaxim.ai/docs/prompt-engineering/prompt-deployment
- **CI**：GitHub Action `maximhq/actions/test-runs@v1`。〔docs〕https://www.getmaxim.ai/docs/offline-evals/via-sdk/prompts/ci-cd-integration
- **定價**：$29 / $49 per seat/月。〔官方〕https://www.getmaxim.ai/evals/pricing
- **Backtest 與 gate**：沒有找到依評分自動 promote 或 rollback。

#### HoneyHive
- **收購**：Elastic 於 2026-11-19 宣布已簽約收購。〔官方〕https://www.elastic.co/blog/elastic-and-honeyhive
- **資料模型**：wide-event，session 本身就是根 event，子 event 用 `parent_id` 串成樹。OTel-native，semconv 以 GenAI 為主。〔docs〕https://docs.honeyhive.ai/v2/tracing/concepts
- **其他功能**：線上評分、annotation queues、Prompt Deployments，免費方案就包含 CI/CD。〔官方〕https://www.honeyhive.ai/pricing
- **CI（這批產品中最完整）**：用 commit SHA 當 baseline，PR 上跑 `compare_runs()`，有退步就 exit 1，並發 PR comment。〔docs〕https://docs.honeyhive.ai/v2/evaluation/ci-regression-detection
- **Backtest 與 gate**：自動 promote 和 rollback 沒找到。

#### Vellum
- **狀態**：
  - 2026-05 轉型做個人助理。
  - 託管的 Personal Assistant Platform 已宣布關閉，2026-12-13 停止登入。〔官方〕https://www.vellum.ai/vellum-assistant-platform-shutdown
  - 原本的企業平台沒有公開的關閉公告，docs changelog 停在 2026-02。
- **值得參考的設計**：Release 模型。
  - Environments、Promote、Revert。
  - Release Tags 分 LATEST、浮動、固定三種。
  - Protected Release Tags 必須先有 approval。〔docs〕https://docs.vellum.ai/product/deployments/release-reviews

#### Patronus AI
- **狀態**：docs 首頁寫「The LLM evaluation platform documented on this site is retired」，Lynx、GLIDER、Percival 全部退役，公司改做 RL 環境。〔docs〕https://docs.patronus.ai/

#### Humanloop
- **狀態**：2025-08-13 宣布加入 Anthropic，平台於 2025-09-08 關閉。〔官方〕https://humanloop.com/docs/changelog/2025/08
- **性質**：TechCrunch 報導這是 acqui-hire，沒有收購資產或 IP。〔第三方〕https://techcrunch.com/2025/08/13/anthropic-nabs-humanloop-team-as-competition-for-enterprise-ai-talent-heats-up/

---

## 差異化主張驗證（backtest → 自動 promote / rollback）

### 拆解

把 positioning.md 的主張拆成 5 個要素：
- **A**：比較時用正式環境流量。
- **B**：用凍結的固定切片（同一批輸入做 paired 比較或 replay）。
- **C**：自動 promote 並自動 rollback。
- **D**：CI 原生。
- **E**：有簽章或 audit 報告。

### 反例對照

| 產品 | A 正式流量 | B 凍結切片 | C 自動 promote＋rollback | D CI 原生 | E 簽章 / audit | 判定 |
|---|---|---|---|---|---|---|
| LaunchDarkly AI Configs Guarded Rollouts | 是（live） | 否 | **是**（ramp 到 100%，退步時自動 rollback） | 部分 | 只有 audit log | 部分反例，live 類裡最接近 |
| GrowthBook Safe Rollouts | 是 | 否 | **是** | 否 | 無 | 部分反例 |
| Datadog Prompt Guarded Rollout（Preview） | 是 | 否 | 半（只會自動暫停） | 部分 | 無 | 部分 |
| Statsig Release Pipelines | 是 | 否 | 半（要用 webhook 與 API 自己串） | 部分 | 無 | 部分 |
| Pramana | 是（錄製的正式流量） | 是 | 否 | 是 | **是**（hash-chain 加簽章） | 部分反例，replay 類裡最接近 |
| Raindrop Simulations（beta） | 是 | 是（預設 10 events） | 否 | 是（PR） | 無 | 部分 |
| Regrada / whatif / Moda / Open Token | 是 | 是 | 否 | 是或部分 | 無 | 部分 |
| PromptLayer Backtest | 是（request history） | 是 | 否（之後由人指定 label） | 部分 | 無 | 部分 |
| LangSmith backtest、CI/CD 範例、Engine | 是 | 是 | 否 | 是 | 無 | 部分 |
| Arize AX Airflow DAG | 間接（每天把 spans 加進 dataset） | 是 | **是**（prompt label；使用者自營範例） | Airflow | 無 | 部分反例 |
| Langfuse | 可 | 是 | **否**（官方明說沒有） | 是 | audit 只在 EE | 不是 |
| toolkit-eval-harness（OSS） | 否（dataset） | 是 | 否 | 是 | **是**（in-toto） | 部分（Δ gate 加簽章報告的形狀最像） |
| Argo Rollouts / Flagger 加 LLM 指標 | 是 | 否 | 是 | GitOps | 無 | DIY，不是產品 |
| Openlayer | dataset，加上 prod 上跑同一批 test | 否 | 否（只擋 release） | 是 | 行銷稱「tamper-evident record」 | 部分 |

各列的引述原文：
- LaunchDarkly：「A 100% rollout, or a pause, with automatic rollback if enabled」、「The rollout only ever acts on negative impact ... a clean rollout does not necessarily support any improvement claim」。〔docs〕https://launchdarkly.com/docs/guides/experimentation/shipping-llm-changes ；AI Configs 的 changelog（2025-07-24）https://launchdarkly.com/changelog/guarded-rollouts-for-ai-configs/
- GrowthBook：「automatically rolls back and disables the rule if any of them regress significantly」。〔docs〕https://docs.growthbook.io/features/safe-rollouts
- Pramana：「replays your own recorded production runs」、「hash-chained as it arrives and signed when you export it」、「Exits non-zero when that run diverges」。〔landing〕https://www.reliai.in/
- Langfuse：「As of July 2026, there is no automated promotion based on metric thresholds」、「Langfuse does not route or split traffic for you」。〔docs〕https://langfuse.com/resources/engineering/prompt-cicd
- toolkit-eval-harness：「An eval regression gate with signed evidence ... (an in-toto Statement)」。〔repo〕https://github.com/AKIVA-AI/toolkit-eval-harness
- Raindrop：〔行銷〕https://www.raindrop.ai/for-ai/test-ai-agent-changes-before-deploy/
- PromptLayer：〔docs〕https://docs.promptlayer.com/onboarding-guides/backtesting-prompt-changes
- Statsig：〔行銷〕https://www.statsig.com/blog/automating-safe-ai-config-rollouts
- Openlayer：〔行銷〕https://www.openlayer.com/blog/cicd-eval-gates-block-merges-model-failure
- Argo Rollouts / Flagger：〔docs〕https://docs.flagger.app/main/usage/deployment-strategies

已排除、不構成反例的：
- Portkey / LiteLLM canary：weight 要手調，fallback 只看 status code。https://docs.portkey.ai/docs/product/ai-gateway/canary-testing
- SageMaker Shadow Tests：看 dashboard 後手動 promote，也沒有品質指標。https://docs.aws.amazon.com/sagemaker/latest/dg/shadow-tests-complete.html
- Harness CV：只看 APM 指標。
- Not Diamond：router 要手動重新訓練。
- OpenAI Evals：API 已於 2026-11-30 關閉。
- Distributional：產品已 sunset，改名 Talaria Scientific。https://distributional.com/blog/driving-confidence-in-ai-understanding-deployment-testing-through-model-version-updates
- Anthropic：本輪沒找到相關產品功能（未深查）。

### 結論

- **A+B+C+D+E 的完整組合：沒找到符合的產品，主張在 2026-12 仍成立。**
- **但成立與否高度依賴兩個條件：「凍結切片」與「正向 Δ 才 promote」。** 拿掉這兩個條件，LaunchDarkly 和 GrowthBook 就已經是近乎完全的反例。
- **建議改寫 positioning.md 與 README 的主張句**：
  > 沒有產品在同一個 primitive 裡同時做到：凍結的正式流量 replay 切片（加上紅隊 dataset）→ 對 baseline 判定正向 Δ≥X → 自動切流量、失敗自動 rollback → 產出可第三方驗證的簽章 promotion report。現有產品各自只做到一段：live guarded rollout 只看會不會退步，replay CI gate 不會切流量，簽章 replay 不會 promote。
- **對 gatelane 自身的誠實檢查**（依程式碼）：
  - **簽章**：目前是 HMAC-SHA256 對稱金鑰（`packages/gatelane-engine/src/sign.ts`、`packages/source-prod-slice/src/signed-report.ts`），驗證方必須持有同一把 secret，弱於 Pramana 與 in-toto/Sigstore。
  - **切流量**：canary 的 `traffic_percent` 只由 `apps/worker/src/canary-api.ts` 與 `scheduled.ts` 讀寫，repo 內沒有任何 gateway 或 feature flag 會消費它。「route 100% of traffic」目前只是狀態機上的值。
  - **rollback 判定**：auto-rollback 規則只有 `metric_drop` 單一門檻，沒有 sequential test，沒有樣本數下限，也沒有 SRM 檢查。LaunchDarkly 這幾項都有。
  - 以上三點不補，「完整組合」的主張在 due diligence 時站不住（推論）。

---

## OpenTelemetry GenAI semantic conventions 現況（2026-12）

- **Repo 搬遷**：
  - 主 repo v1.42.0（2026-06-12）把所有 `gen_ai.*` 與 MCP 定義標為 deprecated，搬到 `open-telemetry/semantic-conventions-genai`。
  - 主 repo 最新版是 v1.45.0（2026-11-02，`gh api` 查證）。
  - 新 repo 第一版 v0.1.0 於 2026-11-21 發佈，依賴主 repo v1.45.0。https://github.com/open-telemetry/semantic-conventions-genai/releases
- **穩定度**：全部 Development，沒有任何 GenAI 屬性是 stable。https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/README.md
- **Opt-in 與內容擷取**：
  - `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental` 是舊的過渡值，v0.1.0 已移除這段 transition guidance。
  - 內容擷取改由 `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` 控制，預設 `NO_CONTENT`，可選 `SPAN_ONLY`、`EVENT_ONLY`、`SPAN_AND_EVENT`。
- **Span 定義**：
  - Inference：`chat`、`generate_content`、`text_completion`。
  - `embeddings`。
  - `create_agent`。
  - `invoke_agent` 分兩種：client 用於遠端呼叫，internal 用於同 process，`invoke_workflow` 已併入 internal。
  - 新增 `plan`。
  - `execute_tool`：span name 必須是 `execute_tool {gen_ai.tool.name}`，另有 skill 子型別與 `transfer`（handoff）。
  - 新增 internal 的 `gen_ai.retrieval` span，舊的 retrieval client span 已 deprecated。
  - 新增 memory、`fetch_response`、realtime、A2A 三種 binding。
- **Agent metrics**：`gen_ai.invoke_agent.duration`、`.inference_calls`、`.tool_calls`。
- **Token metrics**：舊的 `gen_ai.client.token.usage` 被拆成 `gen_ai.client.inference.operation.{input,output}_tokens` 等新指標。
- **Messages 的演進**：
  - v1.37.0（2025-08）移除每則訊息一個 event 的做法，改用 `gen_ai.input.messages`、`gen_ai.output.messages`、`gen_ai.system_instructions`，同版本把 `gen_ai.system` 改名為 `gen_ai.provider.name`。
  - v0.1.0 把 `gen_ai.client.inference.operation.details` event（以 log record 發送）改為 recommended，並要求結構化值：span 上不再接受 JSON 字串。
- **Eval 對應**：`gen_ai.evaluation.result` event，屬性有 `gen_ai.evaluation.name`、`score.value`、`score.label`、`explanation`，掛在被評估的 span 下。https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-events.md
- **MCP**：
  - Span name 為 `{mcp.method.name} {gen_ai.tool.name}`。
  - Metrics：`mcp.client/server.operation.duration`、`session.duration`。
  - context 依 SEP-414 透過 `params._meta` 傳遞 `traceparent`。
- **廠商支援宣稱**：
  - Datadog 寫的是 1.37+，還沒反映 v0.1.0 的改名。
  - 其他宣稱支援的有 Langfuse、Phoenix 與 AX、Braintrust、Opik、MLflow、Weave、Galileo/Splunk、Maxim、HoneyHive、Confident AI、Laminar、AWS Bedrock AgentCore 與 OpenSearch、Honeycomb、Elastic、Mixpanel。
  - 「支援 GenAI semconv」已是標配，不構成差異化。

---

## 功能矩陣

- 「✓」＝官方文件確認；「行」＝只有行銷宣稱；「範例」＝官方範例，需要使用者自建；「—」＝沒找到；「?」＝未查證。
- Self-host 欄：OSS＝開源可自架；EE＝只限企業版。
- gatelane 欄依 repo 程式碼判斷。

| 產品 | OTLP 接收 | GenAI semconv | 線上評分 | Annotation queue | Datasets / experiments | Prompt 管理 | Playground | CI gate | Self-host | 正式流量 backtest | 自動 promote / rollback |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Arize Phoenix | ✓ | ✓（轉成 OpenInference） | 需自行排程 | ? | ✓ | ✓ | ✓（span replay） | 範例（exit code） | OSS（ELv2） | 單筆 replay | — |
| Opik | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | pytest | OSS | — | — |
| Helicone | 經 OpenLLMetry | ? | —（只收外部 scores） | ? | 已下架 | ✓ | ✓ | — | OSS | — | — |
| OpenLLMetry / Traceloop | （SDK 輸出） | ✓ | ✓（Monitors） | ? | ✓ | ✓（強制依序部署） | ✓ | ✓（PR comment） | EE | — | — |
| Lunary | ? | ? | ? | ✓（human reviews） | 行 | ✓ | ✓ | — | EE | — | — |
| Laminar | ✓ | ✓ | Signals | ✓ | ✓ | ? | ✓ | ✓（exit code） | OSS | 單筆 replay | — |
| OpenLIT | ✓ | ? | ✓（排程） | — | 部分 | ✓ | ✓ | SDK | OSS | — | — |
| Logfire | ✓ | ✓（OTel） | ✓ | 行 | ✓ | ✓（label） | ✓ | — | EE | — | 手動 canary 與 label rollback |
| MLflow | ✓ | ✓（收與發） | ✓ | 僅 Databricks | ✓ | ✓ | ? | 自寫 | OSS | 手動 | 範例（Databricks） |
| W&B Weave | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — | EE | 行（Agent Lens） | — |
| Agenta | ✓（僅 HTTP） | ? | ✓ | ✓ | ✓ | ✓ | ✓ | — | OSS | — | — |
| promptfoo | 僅 eval 期間 | ✓ | EE | — | ✓（config） | — | 本地 viewer | ✓（Action） | OSS | — | — |
| DeepEval / Confident AI | ✓（僅 HTTP） | ✓ | ✓ | ✓ | ✓ | ✓ | ? | ✓（PR Eval Gate） | 框架 OSS；平台 EE | —（官方反對） | — |
| Ragas | — | — | — | — | ✓（library） | — | — | — | library | — | — |
| Evidently | Tracely | ? | 商業版 | — | ✓ | ✓ | — | Test Suites | OSS | — | — |
| LangSmith | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | EE | ✓（教學、Engine replay） | 範例（CI gate） |
| Braintrust | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（env） | ✓ | ✓（PR comment；門檻要自寫） | EE（BYOC） | 手動 | — |
| Arize AX | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（範例） | EE | 間接（spans 轉 dataset） | **範例**（Airflow DAG） |
| Datadog | ✓ | ✓（1.37+） | ✓ | ✓ | ✓ | ✓ | ✓ | 行 | — | live A/B | **半**（自動放量與暫停，手動 rollback） |
| Galileo / Splunk | ✓ | ✓ | ✓（Luna） | ✓ | ✓ | ✓ | ✓ | unit test | EE（on-prem） | — | — |
| Maxim | ✓ | ✓（v1.39） | ✓ | ✓ | ✓ | ✓（條件式） | ✓ | ✓（Action） | EE | — | — |
| HoneyHive | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓（exit 1 加 PR comment） | EE | 行 | — |
| Vellum | ? | ? | ✓ | ? | ✓ | ✓（Release） | ✓ | API | EE | — | 手動 Revert 加審核 |
| **gatelane（2026-12-06）** | ✓（OTLP/HTTP JSON；protobuf 未支援，排在 P6） | 部分（見下方說明） | —（P3） | —（只有手動評分 UI，P2；queue 排在 P3） | ✓（freeze-slice，content-addressed；replay＋compare＋簽章報告） | —（P4） | —（P5） | ✓（`packages/ci-adapter`：exit code、GH outputs、step summary） | ✓（自己的 Cloudflare 帳號，Apache-2.0） | ✓（`freeze-slice` 加 `gate --dataset-source prod`） | 部分（見下方說明） |

gatelane 兩個「部分」的具體內容：
- **GenAI semconv**：`apps/worker/src/otlp.ts` 已處理 `gen_ai.input/output.messages`、`operation.name`、`usage.*`、`request.*`，以及舊版的 per-message events。尚未處理：
  - `gen_ai.provider.name` / `gen_ai.system`
  - `gen_ai.conversation.id` 對應到 session
  - `gen_ai.agent.name` / `gen_ai.tool.name`
  - `plan` / `retrieval` / `invoke_workflow` span
  - `gen_ai.evaluation.result` 對應到 scores
  - OTLP logs（`operation.details` event 是用 log record 發送的）
  - `*_ref` 外部儲存參照
- **自動 promote / rollback**：canary 狀態機加 cron 的 `metric_drop` 自動 rollback 已經有了，但 `traffic_percent` 沒有任何 gateway 會讀，所以不會真的切流量；簽章是 HMAC，不是公開金鑰簽章。

---

## 對 gatelane 的建議

### 要借鏡的設計（依 docs/plans/langfuse-parity.md 分期）

| 期 | 借鏡對象 | 具體建議 |
|---|---|---|
| P1（已完成，補洞） | semconv v0.1.0、Opik、Galileo | OTLP 接收補上以下對應：`gen_ai.conversation.id` 對應到 session（Opik、Galileo 都這樣做）；`gen_ai.provider.name` 與 `gen_ai.system` 兩個都接受；`plan`、`retrieval`、`invoke_workflow` 對應 observation type；`gen_ai.evaluation.result` 寫進 `scores`（Braintrust 已這樣做）。另外開 `/v1/otel/v1/logs` 接收 `gen_ai.client.inference.operation.details`。 |
| P3 評分迴圈 | Opik rules、Confident AI、LaunchDarkly | online evaluator 的設定沿用業界共識：scope 選 trace、span 或 session，加 filter 和 sampling rate，只對新資料生效，另外提供 backfill。annotation queue 加一條 automation：低分 trace 自動進 queue（Opik、Datadog 都有），標完可一鍵加入 dataset，再回流成 freeze-slice。 |
| P4 Prompt 管理 | Logfire Managed Variables、Vellum Release、Traceloop | prompt 版本不可變，加上可移動的 label（`production`、`canary`、自訂）。Vellum 的 Protected label（必須先有 approval）可以直接改成「必須附 gatelane 簽章 PromotionReport 才能移到 `production`」，讓 P4 與 promotion gate 接在一起（推論）。observation 寫入 `gen_ai.prompt.name` 和 `gen_ai.prompt.version`（semconv 已定義）。 |
| P5 Playground | Arize、Datadog、Laminar span replay | 從 trace 的 generation 一鍵載入 playground 換參數重跑，這已是標配。可以再加「把這次重跑存成 candidate，丟進 gate」，作為 playground 通往 gate 的入口。 |
| P6 SDK 與文件 | MLflow dual export、semconv v0.1.0 | `exportTurnsToOTel` 依 v0.1.0 輸出：messages 用結構化值、`execute_tool {name}` 命名、score 用 `gen_ai.evaluation.result`。README 與 positioning.md 的市場表和 backtest 段落依本文件更正，例如 Arize 和 Galileo 不再獨立、Helicone 現在屬 Experiential Labs、Datadog 已有 live 流量實驗與 Guarded Rollout，stars 也要更新。 |
| P7（建議新增，plan 目前只到 P6） | LaunchDarkly、GrowthBook、Pramana、in-toto | 把差異化主張變成真的，三項見下一節。 |

### P7 草案：讓差異化主張站得住

1. **簽章升級為公開金鑰簽章**：從 HMAC 換成 Ed25519，報告格式改用 in-toto Statement 或 DSSE，可選 Sigstore。這樣 auditor 不需要 secret 就能驗證。在 toolkit-eval-harness、Pramana、AIDEFEND 的「signed promotion evidence」都已是公開實踐的情況下，HMAC 會是明顯短板。
2. **traffic actuator 接到現成工具，不要自己做 gateway**（符合 positioning 的「不做 gateway」）：
   - 把 `traffic_percent` 和 promote / rollback 決策寫到外部系統，例如 LaunchDarkly 或 GrowthBook 的 flag、Statsig、Cloudflare AI Gateway 或 LiteLLM 的 weight、Logfire、Langfuse prompt label。
   - 每次寫入都記進 audit log。
   - 有了這一步，「auto-route / auto-rollback」才是真的。
3. **判定統計化**：
   - 正向條件：Δ 的 paired bootstrap 信賴區間下界要 ≥ X。
   - 負向條件：用 sequential test 監控退步，加上最少樣本數與 SRM 檢查。
   - 把 LaunchDarkly 自己承認的弱點（「does not support any improvement claim」）寫成 gatelane 的賣點。
4. **定位措辭**：改用前面「結論」一節的建議句，並把紅隊 dataset 放進同一個 gate。現有的 live rollout 類（LaunchDarkly、Datadog）和 replay 類（Pramana、Raindrop）都沒有做安全回歸，這是目前沒看到競品覆蓋的組合（推論）。

### 差異化機會與威脅

- **機會**：
  - **Self-host 的空缺**。Helicone、Humanloop、Patronus、Evidently Cloud、Vellum 都退場，Lunary 轉為閉源。主流商業產品的 self-host 都只限 EE。「自己的 Cloudflare 帳號、Apache-2.0、含 promotion gate」在 OSS 陣營裡少見，主要對手是 Opik（Apache-2.0）和 Langfuse。
  - **安全加品質用同一個 gate**。live rollout 類和 replay 類都不做紅隊回歸；promptfoo 有紅隊但不做 promotion，而且被 OpenAI 收購後方向偏向 OpenAI Frontier。
- **威脅**：
  - **最可能補完拼圖的對手**：
    - LaunchDarkly 或 GrowthBook 在 guarded rollout 前面加一道 replay gate。
    - Pramana 或 Raindrop 加上 traffic switch。
    - Langfuse 在 ClickHouse 旗下補上「automated promotion」，目前官方明說沒有。
    - Datadog 把 Guarded Rollout 從 Preview 推到 GA，並加上 auto-rollback。
  - **對 replay 的方法論質疑**：Confident AI 公開主張「replaying transcripts」不適合多輪對話。gatelane 的 replay 需要說清楚：tool 結果怎麼處理（Raindrop 的做法是用 production trace 模擬 tool）、怎麼和 baseline 的變異做對照（Pramana 用 control run）。

---

## 來源清單

存取日期均為 2026-12-06。GitHub 數據以 `gh api repos/<owner>/<repo>` 與 `gh api repos/<owner>/<repo>/releases/latest` 取得，repo 包括：Arize-ai/phoenix、comet-ml/opik、Helicone/helicone、traceloop/openllmetry、lunary-ai/lunary（404）、lmnr-ai/lmnr、mlflow/mlflow、wandb/weave、Agenta-AI/agenta、promptfoo/promptfoo、confident-ai/deepeval、vibrantlabsai/ragas、openlit/openlit、pydantic/logfire、evidentlyai/evidently、langfuse/langfuse、open-telemetry/semantic-conventions、Arize-ai/openinference。

以下 URL 由各子研究筆記彙整、去重：

- https://9io.ai/blog/opentelemetry-llm-tracing
- https://agent-observability-docs.splunk.com/
- https://agent-observability-docs.splunk.com/saas/billing-and-usage.md
- https://agent-observability-docs.splunk.com/saas/overview.md
- https://agent-observability-docs.splunk.com/sdk-api/third-party-integrations/opentelemetry-and-openinference/integration-recommendations
- https://agenta.ai/blog/commercial-open-source-is-hard-our-journey
- https://agenta.ai/blog/introducing-agenta-2-0
- https://agenta.ai/docs/1.0/observability/trace-with-opentelemetry/otel-collector-configuration
- https://agenta.ai/docs/changelog/agenta-is-now-a-workspace-for-building-agents
- https://agenta.ai/docs/changelog/annotation-queues
- https://agenta.ai/docs/changelog/online-evaluation
- https://agenta.ai/docs/reference/api-guide/tracing
- https://agenta.ai/pricing
- https://agnost.ai/blog/helicone-alternatives
- https://aicompliancevendors.com/vendors/patronus-ai
- https://aidefend.net/techniques/AID-H-007.004/
- https://api.braintrust.dev/otel
- https://api.getmaxim.ai/v1/otel
- https://app.evidently.cloud/organizations
- https://arize.com/blog/alyx-2-0-the-ai-agent-that-actually-plans/
- https://arize.com/blog/arize-ai-raises-70m-series-c-to-build-the-gold-standard-for-ai-evaluation-observability/
- https://arize.com/blog/from-observability-to-context-whats-next-for-arize-phoenix
- https://arize.com/blog/from-production-traces-to-better-ai-agents-automating-the-llmops-feedback-loop/
- https://arize.com/blog/how-to-add-llm-evaluations-to-ci-cd-pipelines
- https://arize.com/compare/
- https://arize.com/docs/ax/concepts/otel-openinference/semantic-conventions
- https://arize.com/docs/ax/evaluate/run-evals-on-traces
- https://arize.com/docs/ax/improve/ci-cd-for-automated-experiments
- https://arize.com/docs/ax/improve/test-a-prompt
- https://arize.com/docs/ax/integrations/orchestration/airflow/airflow-provider
- https://arize.com/docs/ax/prompts/prompt-playground/production-replay
- https://arize.com/docs/ax/release-notes
- https://arize.com/docs/ax/security-and-settings/pricing-and-usage
- https://arize.com/docs/phoenix
- https://arize.com/docs/phoenix/evaluation/server-evals/overview
- https://arize.com/docs/phoenix/learn/resources/faqs/what-is-the-difference-between-phoenix-and-arize
- https://arize.com/docs/phoenix/release-notes/03-2026/03-11-2026-session-turns-api
- https://arize.com/docs/phoenix/release-notes/05-2026/05-15-2026-otel-semconv-conversion
- https://arize.com/docs/phoenix/release-notes。獨立的「annotation
- https://arize.com/docs/phoenix/sdk-api-reference/typescript/packages/phoenix-client/annotations
- https://arize.com/docs/phoenix/self-hosting
- https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/overview
- https://arize.com/docs/phoenix/tracing/concepts-tracing/otel-openinference/signals
- https://arize.com/docs/phoenix/tracing/how-to-tracing/feedback-and-annotations/evaluating-phoenix-traces
- https://arize.com/pricing
- https://arize.com/pricing/
- https://arize.com/resources/llm-and-agent-evaluation-platforms
- https://balazscsorba.com/tools/opik
- https://beta.app.ragas.io/
- https://blog.lo0.es/en/posts/canary-blue-green-shadow-llm-models/
- https://blogs.cisco.com/news/cisco-announces-the-intent-to-acquire-galileo
- https://callsphere.ai/blog/vw6h-argo-rollouts-canary-ai-agent-metric-ai-plugin-2026
- https://coreweave.com/blog/automate-agent-observability-and-improvement-with-coreweave-agent-lens
- https://cybercompanyprofiles.com/companies/patronus-ai
- https://deepeval.com/docs/evaluation-unit-testing-in-ci-cd
- https://developer.harness.io/continuous-delivery/use-continuous-delivery/verify-deployments/verify-deployments-with-the-verify-step
- https://developers.openai.com/api/docs/guides/evals
- https://developers.openai.com/cookbook/examples/evaluation/use-cases/completion-monitoring
- https://distributional.com/blog/driving-confidence-in-ai-understanding-deployment-testing-through-model-version-updates
- https://docs.affinidi.com/products/affinidi-trust-fabric/agent-stream/how-to-guides/drift/replay-captured-traffic-against-a-candidate/
- https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/supported-frameworks-generic.html
- https://docs.aws.amazon.com/opensearch-service/latest/developerguide/observability-ai.html
- https://docs.aws.amazon.com/sagemaker/latest/dg/shadow-tests-complete.html
- https://docs.braintrust.dev/admin/deployment
- https://docs.braintrust.dev/admin/deployment/byoc
- https://docs.braintrust.dev/annotate/human-review
- https://docs.braintrust.dev/deploy/environments
- https://docs.braintrust.dev/evaluate/compare-experiments
- https://docs.braintrust.dev/evaluate/prompts/versions
- https://docs.braintrust.dev/evaluate/run-in-ci
- https://docs.braintrust.dev/evaluate/score-online
- https://docs.braintrust.dev/integrations/sdk-integrations/opentelemetry/attributes
- https://docs.braintrust.dev/integrations/sdk-integrations/opentelemetry/send-traces-and-logs
- https://docs.braintrust.dev/loop
- https://docs.braintrust.dev/observe/examine-traces
- https://docs.braintrust.dev/plans-and-limits
- https://docs.coreweave.com/_llms/en/forge/weights-and-biases.md
- https://docs.coreweave.com/products/wandb/weave/guides/platform/ingest-sampling
- https://docs.coreweave.com/products/wandb/weave/guides/platform/weave-self-managed
- https://docs.coreweave.com/products/wandb/weave/guides/tracking/otel
- https://docs.coreweave.com/products/wandb/weave/reference/service-api
- https://docs.coreweave.com/release-notes/server-releases-archived
- https://docs.databricks.com/aws/en/mlflow/deployment-job
- https://docs.datadoghq.com/agent_observability/llms.txt
- https://docs.datadoghq.com/deployment_gates.md
- https://docs.datadoghq.com/llm_observability/improve.md
- https://docs.datadoghq.com/llm_observability/improve/online_experiments.md
- https://docs.datadoghq.com/llm_observability/improve/online_experiments/prompt_experimentation.md
- https://docs.datadoghq.com/llm_observability/instrument/otel_instrumentation.md
- https://docs.datadoghq.com/llm_observability/investigate/evaluations.md
- https://docs.evidentlyai.com/docs/platform/monitoring_overview
- https://docs.evidentlyai.com/docs/platform/tracing_overview
- https://docs.evidentlyai.com/docs/platform/tracing_setup
- https://docs.evidentlyai.com/docs/setup/self-hosting
- https://docs.evidentlyai.com/faq/oss_vs_cloud
- https://docs.experientiallabs.ai/kb/compare/helicone
- https://docs.flagger.app/main/usage/deployment-strategies
- https://docs.galileo.ai/api/experiments-api-guide
- https://docs.galileo.ai/release-notes
- https://docs.galileo.ai/sdk-api/experiments/experiments
- https://docs.galileo.ai/sdk-api/experiments/running-experiments-in-unit-tests
- https://docs.galileo.ai/sdk-api/logging/distributed-tracing-otel
- https://docs.galileo.ai/sdk-api/logging/logging-basics
- https://docs.galileo.ai/sdk-api/third-party-integrations/opentelemetry-and-openinference/integration-recommendations
- https://docs.getbifrost.ai/enterprise/prompt-deployments
- https://docs.growthbook.io/features/safe-rollouts
- https://docs.growthbook.io/guides-for-agents/test-llm-prompt-model-change
- https://docs.helicone.ai/features/advanced-usage/scores
- https://docs.helicone.ai/features/experiments
- https://docs.helicone.ai/getting-started/integration-method/openllmetry
- https://docs.honeyhive.ai/tracing/online-experimentation
- https://docs.honeyhive.ai/v2/concepts
- https://docs.honeyhive.ai/v2/evaluation/ci-regression-detection
- https://docs.honeyhive.ai/v2/introduction/what-is-hhai
- https://docs.honeyhive.ai/v2/monitoring/onlineevals
- https://docs.honeyhive.ai/v2/tracing/concepts
- https://docs.laminar.sh/platform
- https://docs.langchain.com/langsmith/annotation-queues
- https://docs.langchain.com/langsmith/changelog
- https://docs.langchain.com/langsmith/cicd-pipeline-example
- https://docs.langchain.com/langsmith/evaluation-concepts
- https://docs.langchain.com/langsmith/evaluation-types
- https://docs.langchain.com/langsmith/pytest
- https://docs.langchain.com/langsmith/run-backtests-new-agent
- https://docs.langchain.com/langsmith/self-hosted-changelog
- https://docs.langchain.com/langsmith/trace-with-opentelemetry
- https://docs.langchain.com/langsmith/vitest-jest
- https://docs.litellm.ai/docs/proxy/auto_routing
- https://docs.litellm.ai/docs/proxy/deploy/ha/canary
- https://docs.mixpanel.com/docs/agent-intelligence
- https://docs.notdiamond.ai/docs/router-training-quickstart
- https://docs.openlit.io/latest/openlit/evaluations/evaluators
- https://docs.openlit.io/latest/openlit/evaluations/overview
- https://docs.openlit.io/latest/openlit/evaluations/programmatic-evals
- https://docs.patronus.ai/
- https://docs.portkey.ai/docs/product/ai-gateway/canary-testing
- https://docs.portkey.ai/docs/product/ai-gateway/fallbacks
- https://docs.promptlayer.com/onboarding-guides/backtesting-prompt-changes
- https://docs.statsig.com/agent-experimentation/configs
- https://docs.statsig.com/agent-experimentation/online-evaluation
- https://docs.vellum.ai/changelog
- https://docs.vellum.ai/product/deployments/deployment-lifecycle-management
- https://docs.vellum.ai/product/deployments/environments.mdx
- https://docs.vellum.ai/product/deployments/release-reviews
- https://docs.vellum.ai/product/deployments/release-tags
- https://docs.vellum.ai/product/evaluation/online-evaluations.md
- https://docs.vellum.ai/product/evaluation/quantitative-evaluation.md
- https://docs.vellum.ai/product/monitoring/llms.txt
- https://docs.vellum.ai/self-hosting/getting-started/introduction.md
- https://documentation.confident-ai.com/llm-evaluation/evaluation-features/ab-regression-testing
- https://dr-gareth-roberts.github.io/insideLLMs/advanced/Verifiable-Evaluation.html
- https://druce.ai/governance/wiki/vendors/weights-and-biases
- https://evalsreview.com/tools/laminar
- https://faun.dev/toolbox/arize-ax-vs-arize-phoenix
- https://fortune.com/2025/10/20/exclusive-early-ai-darling-langchain-is-now-a-unicorn-with-a-fresh-125-million-in-funding/
- https://galileo.ai/llms.txt
- https://getopentoken.com/evals
- https://github.com/AKIVA-AI/toolkit-eval-harness
- https://github.com/Arize-ai/phoenix
- https://github.com/Arize-ai/tutorials/commit/649c6af7eedea383b782e6136d618af67d595758
- https://github.com/aws-samples/sample-oh-my-aidlcops/blob/main/plugins/agenticops/skills/autopilot-deploy/SKILL.md
- https://github.com/bhargavchintam/aureproof
- https://github.com/braintrustdata/eval-action
- https://github.com/comet-ml/opik
- https://github.com/langchain-samples/cicd-pipeline-example
- https://github.com/maxjeffwell/lunary
- https://github.com/open-telemetry/community/issues/2571
- https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/README.md
- https://github.com/open-telemetry/semantic-conventions-genai/blob/main/docs/gen-ai/gen-ai-events.md
- https://github.com/open-telemetry/semantic-conventions-genai/blob/main/reference/README.md
- https://github.com/open-telemetry/semantic-conventions-genai/releases
- https://github.com/princenyeche/whatif
- https://github.com/promptfoo/promptfoo-action
- https://github.com/vibrantlabsai/ragas/releases
- https://honeycomb.mintlify.app/send-data/use-cases/agents
- https://humanloop.com/
- https://humanloop.com/docs/changelog/2025/08
- https://humanloop.com/docs/llms.txt
- https://humanloop.com/docs/v5/explanation/environments.md
- https://humanloop.com/docs/v5/explanation/logs.md
- https://investors.coreweave.com/news/news-details/2026/CoreWeave-Forge-Launches-Turning-the-AI-Loop-Production-Run-Into-a-Better-Model-and-Agent/default.aspx
- https://jimmysong.io/blog/ai-project-lunary-404
- https://laminar.sh/article/best-ai-agent-evaluation-platforms
- https://laminar.sh/article/best-llm-tracing-tools
- https://laminar.sh/article/opentelemetry-genai-semantic-conventions
- https://laminar.sh/docs/agent-evaluations/running-evals
- https://laminar.sh/docs/changelog
- https://laminar.sh/docs/overview
- https://langfuse.com/integrations/native/opentelemetry
- https://langfuse.com/resources/engineering/prompt-cicd
- https://latent.space/wiki/pydantic-4080aa88
- https://launchdarkly.com/changelog/guarded-rollouts-for-ai-configs/
- https://launchdarkly.com/docs/guides/experimentation/shipping-llm-changes
- https://launchdarkly.com/docs/home/releases/guarded-rollouts
- https://launchdarkly.com/docs/home/releases/managing-guarded-rollouts
- https://launchdarkly.com/docs/home/releases/regression-detection
- https://llmtools.cc/tool/maxim/
- https://lunary.ai/
- https://lunary.ai/langfuse-vs-langsmith
- https://lunary.ai/langfuse-vs-lunary
- https://lunary.ai/pricing
- https://medium.com/ai-in-plain-english/dynatrace-paid-915m-for-arize-the-real-story-is-what-theyre-going-to-bill-you-for-7f644def8c2e
- https://mlflow.org/docs/latest/api_reference/python_api/mlflow.genai.html
- https://mlflow.org/docs/latest/genai/data-model
- https://mlflow.org/docs/latest/genai/datasets/end-to-end-workflow/
- https://mlflow.org/docs/latest/genai/eval-monitor/automatic-evaluations.md
- https://mlflow.org/docs/latest/genai/prompt-version-mgmt/version-tracking/compare-app-versions
- https://mlflow.org/docs/latest/genai/tracing/opentelemetry/genai-semconv
- https://mlflow.org/docs/latest/genai/tracing/prod-tracing/
- https://moda.dev/evaluate
- https://modeldiffr.netlify.app/concepts/attestation/
- https://openai.com/index/openai-to-acquire-promptfoo/
- https://openlit.io
- https://openlit.io/enterprise
- https://prefactor.tech/compare/arize-vs-opik
- https://prefactor.tech/compare/galileo-vs-opik
- https://pydantic.dev/articles/best-langfuse-alternatives
- https://pydantic.dev/articles/best-llm-evaluation-tools
- https://pydantic.dev/articles/online-evals-pydantic-logfire
- https://pydantic.dev/articles/three-layer-evals-logfire
- https://pydantic.dev/docs/logfire/cookbook/evaluate-an-agent
- https://pydantic.dev/docs/logfire/evaluate/overview
- https://pydantic.dev/docs/logfire/integrations/pytest
- https://pydantic.dev/docs/logfire/manage/managed-variables
- https://pydantic.dev/llms-full.txt
- https://pydantic.dev/logfire
- https://pydantic.dev/pricing
- https://pypi.org/project/arize-ax-airflow-provider/
- https://pypi.org/pypi/mlflow/json
- https://releases.fru.dev/companies/arize/2026-10
- https://startups.rip/company/traceloop
- https://techcrunch.com/2025/08/13/anthropic-nabs-humanloop-team-as-competition-for-enterprise-ai-talent-heats-up/
- https://techcrunch.com/2026/11/13/ai-agent-startup-langchain-hits-3b-valuation/
- https://toolradar.com/tools/laminar/pricing
- https://traceloop.com/blog/traceloop-is-joining-servicenow
- https://traceloop.com/docs/llms.txt
- https://tracxn.com/d/companies/lunary/__-r_4avNkI3fpicJ4q4PXxL2tgYP6iVl7eG_dGw743rY
- https://tracxn.com/d/companies/openlit/__S7JCo-k0F5fjA-rPUwoB9q_W2THgil0Aq0uQp76MdxE
- https://wandb.ai/site/pricing/
- https://weusedthis.com/products/evidently-cloud
- https://www.aiobs.cloud/langchain-observability/
- https://www.arize.com/docs/ax/improve/test-a-prompt
- https://www.axios.com/pro/enterprise-software-deals/2026/02/17/ai-observability-braintrust-80-million-800-million
- https://www.braintrust.dev/articles/how-to-build-a-prompt-ci-cd-pipeline
- https://www.braintrust.dev/articles/how-to-monitor-prompt-performance-in-production
- https://www.braintrust.dev/articles/llm-eval-pipeline-github-actions
- https://www.braintrust.dev/blog/announcing-series-b
- https://www.braintrust.dev/pricing
- https://www.braintrust.dev/product/evaluate
- https://www.calcalistech.com/ctechnews/article/sjghwiqf11e
- https://www.cisco.com/site/us/en/about/corporate-development/acquisitions/galileo/index.html
- https://www.comet.com/docs/opik/evaluation/annotation_queues
- https://www.comet.com/docs/opik/integrations/github-copilot
- https://www.comet.com/docs/opik/integrations/opentelemetry
- https://www.comet.com/docs/opik/latest/opik-v2-upgrade
- https://www.comet.com/docs/opik/production/online-evaluation/rules
- https://www.comet.com/site/pricing/
- https://www.confident-ai.com/docs/integrations/opentelemetry
- https://www.confident-ai.com/docs/llm-tracing/online-evals
- https://www.confident-ai.com/docs/settings/project/integrations/pr-eval-gate
- https://www.confident-ai.com/knowledge-base/guides/llm-regression-testing
- https://www.confident-ai.com/llms-full.txt
- https://www.confident-ai.com/pricing
- https://www.databricks.com/blog/mlflow-30-unified-ai-experimentation-observability-and-governance
- https://www.datadoghq.com/blog/agent-observability-prompt-management/
- https://www.datadoghq.com/blog/automations-annotation-queues/
- https://www.datadoghq.com/blog/llm-experiments/
- https://www.datadoghq.com/blog/llm-otel-semantic-convention/
- https://www.datadoghq.com/blog/using-evaluation-frameworks-with-agent-observability/
- https://www.datadoghq.com/products/ai/agent-observability/
- https://www.dynatrace.com/news/blog/dynatrace-completes-acquisition-of-arize
- https://www.elastic.co/blog/elastic-and-honeyhive
- https://www.elastic.co/observability-labs/blog/ai-agent-observability-microsoft-foundry
- https://www.experientiallabs.ai/blog/category/launches
- https://www.experientiallabs.ai/blog/observability-and-helicone
- https://www.finsmes.com/2026/03/laminar-raises-3m-in-seed-funding.html
- https://www.getmaxim.ai/articles/top-5-ai-evals-platforms-for-ai-agent-reliability/
- https://www.getmaxim.ai/docs/llms-full.txt
- https://www.getmaxim.ai/docs/llms.txt
- https://www.getmaxim.ai/docs/offline-evals/via-sdk/prompts/ci-cd-integration
- https://www.getmaxim.ai/docs/online-evals/overview
- https://www.getmaxim.ai/docs/online-evals/via-ui/set-up-human-annotation-on-logs
- https://www.getmaxim.ai/docs/prompt-engineering/prompt-deployment
- https://www.getmaxim.ai/docs/tracing/opentelemetry/ingesting-via-otlp
- https://www.getmaxim.ai/evals/pricing
- https://www.helicone.ai/pricing
- https://www.honeyhive.ai/
- https://www.honeyhive.ai/blog/2025-year-in-review
- https://www.honeyhive.ai/blog/elastic
- https://www.honeyhive.ai/blog/honeyhive-raises-7-4m
- https://www.honeyhive.ai/pricing
- https://www.langchain.com/blog/langsmith-preview-builds-test-agent-changes-before-production
- https://www.langchain.com/blog/series-b
- https://www.langchain.com/blog/series-c
- https://www.langchain.com/blog/we-rebuilt-langsmith-around-the-agent
- https://www.langchain.com/langsmith/engine
- https://www.langchain.com/pricing
- https://www.mintlify.com/blog/mintlify-acquires-helicone
- https://www.oodle.ai/articles/datadog-llm-observability-review
- https://www.openlayer.com/blog/cicd-eval-gates-block-merges-model-failure
- https://www.openlayer.com/product/testing
- https://www.openlit.io/pricing
- https://www.patronus.ai/
- https://www.promptfoo.dev/blog/promptfoo-joining-openai/
- https://www.promptfoo.dev/docs/integrations/ci-cd/
- https://www.promptfoo.dev/docs/integrations/github-action/
- https://www.promptfoo.dev/docs/tracing/
- https://www.promptfoo.dev/pricing/
- https://www.ragas.io/
- https://www.raindrop.ai/for-ai/test-ai-agent-changes-before-deploy/
- https://www.regrada.com/
- https://www.reliai.in/
- https://www.snackonai.com/p/mlflow-made-opentelemetry-the-default-substrate-for-llm-tracing-the-gen-ai-semantic-conventions-are
- https://www.splunk.com/en_us/products/agent-observability.html
- https://www.statsig.com/blog/automating-safe-ai-config-rollouts
- https://www.techplained.com/best-llm-observability-tools
- https://www.traceloop.com/docs/integrations/github
- https://www.traceloop.com/docs/prompts/registry
- https://www.traceloop.com/pricing
- https://www.usagepricing.com/blueprint/helicone
- https://www.usagepricing.com/blueprint/patronus-ai
- https://www.usagepricing.com/blueprint/vellum
- https://www.vellum.ai/blog/introducing-vellum
- https://www.vellum.ai/pricing
- https://www.vellum.ai/vellum-assistant-platform-shutdown
