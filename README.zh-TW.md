<div align="center">

# gatelane

**AI 代理的預生產安全與評估閘門。**
安全掃描。品質評估。前後差異比較。一個 CLI。
另外提供 Langfuse 相容的追蹤、評估、prompt 管理與 playground，自行部署在 Cloudflare 上。

[![CI](https://github.com/lanefoundry/gatelane/actions/workflows/ci.yml/badge.svg)](https://github.com/lanefoundry/gatelane/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
![Status](https://img.shields.io/badge/status-early_preview-orange.svg)

[為什麼選 gatelane](#為什麼選-gatelane) · [CLI 指令](#cli-指令) · [追蹤與 prompt](#tracing評分與-promptlangfuse-相容) · [快速開始](#快速開始) · [部署](#部署到-cloudflare) · [文件](#文件) · [路線圖](docs/roadmap.md)

[English](README.md) · [繁體中文](README.zh-TW.md)

</div>

gatelane 是 [lanefoundry](https://github.com/lanefoundry) *-lane 家族的第三個產品。它在「發現漏洞」和「驗證修補沒有造成退化」之間建立閉環，透過在同一個捕獲管線和同一個升級原語上執行安全掃描和品質評估。

- [groundlane](https://github.com/lanefoundry/groundlane) — AI 代理的可信內容存取層
- [looplane](https://github.com/lanefoundry/looplane) — 程式碼代理迭代迴圈
- **gatelane** — 預生產安全與評估閘門

> [!IMPORTANT]
> gatelane 目前是早期預覽版（`0.2.x`）。請勿部署到生產環境；預計每週都會有破壞性更新。

## 為什麼選 gatelane

AI 代理可觀測性與評估市場已經整合。Langfuse → ClickHouse、Arize → Dynatrace、Galileo → Cisco、Traceloop → ServiceNow、W&B → CoreWeave、WhyLabs → Apple、Portkey → Palo Alto Networks；Humanloop 和 Vellum 的託管服務已經關閉。追蹤、線上 LLM-as-judge、標註佇列、資料集、prompt 版本管理和 playground 現在是基本配備。gatelane 也有這些功能（見 [Tracing、評分與 prompt](#tracing評分與-promptlangfuse-相容)），但它們不是 gatelane 存在的理由。

理由在評估的下一步。這一步的每個部分都有人做，但沒有人做在一起：

- **線上防護式發佈**：LaunchDarkly AI Configs、GrowthBook Safe Rollouts 會逐步放量，指標退化時自動回滾。它們只看線上流量的退化，沒有凍結切片，也不會因為正向 Δ 而升級。
- **Datadog** 有線上實驗和 Prompt Guarded Rollout（預覽版），退化時會暫停，但不會回滾。
- **Pramana** 重播錄下的生產執行，並用 hash chain 簽署匯出結果；它擋得住 CI，但不會移動流量。
- **LangSmith、PromptLayer、Langfuse** 可以在生產追蹤上回測，但升級仍是手動。Langfuse 自己的文件寫著：「there is no automated promotion based on metric thresholds」。
- **toolkit-eval-harness**（開源）以成對 Δ 擋 CI，並輸出 in-toto 簽章報告，但用的是固定資料集，不是生產流量。

**沒有產品把這四步做成一個原語：重播凍結的生產流量切片（加上紅隊資料集）→ 只在相對 baseline 的正向 Δ ≥ X 時升級 → 切換流量，失敗時自動回滾 → 輸出第三方可驗證的簽章升級報告。** 這就是 gatelane 正在做的事。

「升級閘門」（promotion gate）是借自發佈工程的術語。在 CI/CD 中，「升級」表示將一個建置從一個階段移到下一個（`dev → staging → canary → production`）。「升級閘門」是版本被允許推進之前必須通過的檢查。在 AI 代理時代，被升級的版本可以是新模型、新 prompt、新的代理路由配置或新的工具 schema——閘門需要驗證新版本在凍結的生產流量切片上至少與當前版本一樣好，**且**不會在已知攻擊有效載荷上退化。

> [!NOTE]
> gatelane 目前的狀態：用 `gatelane keygen` 產生的金鑰時，升級報告帶 Ed25519 簽章，任何人拿公鑰就能驗證（`gatelane verify`，或對 canonical JSON 用 `openssl pkeyutl -verify`）。HMAC 密鑰仍可使用，但驗證者需要同一把密鑰。目前不是 in-toto attestation。建立時帶 `rule` 的 canary 會用固定雜湊分流：由 Worker 代理到 candidate 或 baseline 的 URL，或由你的應用呼叫 `/route`（或用 SDK router）並回報樣本。promote / rollback 依 Welch 檢定加 O'Brien-Fleming 邊界與最小樣本數決定。沒帶 `rule` 的 canary 維持原本單一 `metric_drop` 門檻。

## CLI 指令

| 指令 | 功能 |
|---|---|
| `gatelane gate` | 升級閘門 — 對資料集重播 candidate、judge 評分、與 baseline 比較並簽署報告 |
| `gatelane keygen` / `gatelane verify` | 產生 Ed25519 簽章金鑰對；只用公鑰驗證 gate 報告的簽章 |
| `gatelane freeze-slice` | 將一段時間（`7d`、`24h`、`30d`）的生產捕獲流量凍結為資料集檔案 |
| `gatelane eval` | 依 YAML 設定直接打已部署 agent 的 HTTP endpoint：測試案例、紅隊、藍隊。加 `--otel-endpoint` 會把每個測試和攻擊各送成一條追蹤，可送到 gatelane Worker、Langfuse 或任何 OTLP 後端 |
| `gatelane compare` | 比較兩次 `eval` 結果；有測試退步、新被攻破的攻擊或新被誤擋的一般請求時回傳非 0 |
| `gatelane import` | 把 garak、PyRIT 或 promptfoo 的報告轉成 gatelane 的 run，可接著用 `compare` 和 `--report` |
| `gatelane init` | 產生 `gatelane.yaml` 範本 |

`gate --dataset-source scan` 會重播內建攻擊庫；`prod` 則重播凍結的生產切片。完整參數請執行 `gatelane --help`。獨立的 `scan` / `run` / `snapshot` 指令為規劃中，尚未實作，見 [路線圖](docs/roadmap.md)。

攻擊庫包含 50+ 個 prompt injection 向量，涵蓋直接 prompt injection、透過工具的間接 injection、連鎖攻擊、上下文視窗洪泛、記憶體投毒和工具濫用。整合 [garak](https://github.com/NVIDIA/garak)（NVIDIA）、[PyRIT](https://github.com/Azure/PyRIT)（Microsoft）和 [Promptfoo](https://github.com/promptfoo/promptfoo)（OpenAI）。

品質評估管線將凍結的生產流量切片重播到新模型版本，輸出簽章升級報告。如果 `Δ ≥ threshold`，路由到 canary，否則自動回滾。完整比較見 [positioning](docs/positioning.md#compare-view-vs-promotion-gate) 和 [競品研究](docs/research/competitive/README.md)。

## Tracing、評分與 prompt（Langfuse 相容）

Worker 同時也是一個 LLM 可觀測性與評估後端，使用 Langfuse 的傳輸格式。現有的 instrumentation 可以直接改指向 gatelane，不必送到 Langfuse Cloud。

| 功能 | 內容 |
|---|---|
| 追蹤 | OTLP/HTTP（protobuf 或 JSON，可 gzip），端點為 `/api/public/otel/v1/traces` 和 `/v1/otel/v1/traces`；Langfuse 批次寫入在 `/api/public/ingestion`（`langfuse` JS SDK v3 與 Python SDK v2 使用的路徑）和 `/v1/ingestion`，也接受 Langfuse 舊版單筆寫入端點（`POST /api/public/traces`、`/spans`、`/generations`、`/events`、`/scores`；`PATCH /api/public/spans`、`/generations`）。讀取 `langfuse.*`、OpenTelemetry GenAI 和 OpenInference 屬性，以及 NeMo Guardrails rails。提供追蹤、巢狀 observation、session，以及用量與成本分項。 |
| 指標 | 每個模型的每日次數、token、成本、平均與 p95 延遲。缺少成本時依 token 推算，自訂的模型價格優先。每個用量 bucket 各自定價：cache read、cache write、reasoning。 |
| Dashboard 與告警 | Langfuse 的 Metrics API v2（`/api/public/v2/metrics`：observation 與分數 view、dimension、filter、sum / avg / 百分位數 / histogram、時間分桶）。可自訂 dashboard，widget 有折線、長條、數字、表格。告警規則可對任一指標設定滾動時間窗與門檻，開始觸發與恢復時通知 Slack 或帶簽章的 webhook。 |
| 使用者與搜尋 | Users 頁列出每位使用者的追蹤、session、錯誤、token 與成本。追蹤可搜尋 id、名稱、使用者、session，或對 input、output、metadata 做全文搜尋。 |
| 分數 | 數值、類別、布林、文字和修正（correction）分數，可掛在追蹤、observation 和 session 上；由 score config 驗證。 |
| 線上 LLM-as-judge | evaluator 依條件篩選並抽樣新的追蹤或 observation，以 cron 評分；也可以隨時回補（backfill）。 |
| 人工標註 | 針對追蹤、observation 和 session 的標註佇列。 |
| 評估資料集 | 從追蹤建立可編輯的資料集；凍結後成為以內容雜湊標識的資料集，給 `gatelane gate` 使用。提供 Langfuse dataset API（`/api/public/v2/datasets`、`/api/public/dataset-items`）。Dataset run：用某個版本的應用跑過所有項目，再以 `POST /api/public/dataset-run-items`（`runName`、`datasetItemId`、`traceId`）把每個 trace 連到項目；資料集頁面依項目數、平均延遲、總成本與各分數平均比較各次 run，並可挑兩次 run 逐項對照。 |
| Prompt 管理 | 不可變的版本、部署 label（`production`、`latest`，或自訂）、受保護的 label、prompt 引用（`@@@langfusePrompt:…@@@`），以及每個版本的用量、延遲、成本與分數。prompt 變更時觸發 webhook 或 GitHub `repository_dispatch`。Langfuse prompt API 在 `/api/public/v2/prompts` 與 `/api/public/v3/prompts`。 |
| Playground | 載入某個 prompt 版本或某次追蹤的 generation，編輯後最多並排執行四個 variant，可另存為新的 prompt 版本。支援 LLM connections（OpenAI 相容、Anthropic、Gemini，API key 加密存放）、tool calling、structured output、streaming，執行可記錄成 trace。 |

把 Langfuse SDK 指向 Worker：base URL 填 Worker 位址，secret key 填你的 `GATELANE_CAPTURE_TOKEN`（public key 填什麼都可以）。

```bash
LANGFUSE_BASE_URL=https://gatelane.<your-subdomain>.workers.dev
LANGFUSE_PUBLIC_KEY=pk-lf-gatelane
LANGFUSE_SECRET_KEY=$GATELANE_CAPTURE_TOKEN
```

```ts
import { LangfuseClient } from "@langfuse/client";

const langfuse = new LangfuseClient(); // reads the env vars above
const prompt = await langfuse.prompt.get("support/answer"); // the "production" label
const messages = prompt.compile({ question: "Where is my order?" });
```

prompt API 已用官方 `@langfuse/client` 6.2.0 做過端到端測試（建立、取得、compile、更新 label、刪除）。追蹤寫入已用官方 OpenTelemetry serializer 產生、帶 Langfuse 屬性的 OTLP protobuf 測試過。其他 OTLP exporter 也可以用：送到 `<worker>/v1/otel/v1/traces`，加上 `Authorization: Bearer <token>`。

專案：一個部署可以服務多個應用，和 Langfuse 的專案一樣。每個專案有自己的 traces、scores、dashboards、告警、prompts、datasets、score configs、annotation queues、evaluators、LLM connections、模型價格與 API key（`pk-gl-…` / `sk-gl-…`，在 Projects 頁或用 `POST /v1/projects/:id/api-keys` 建立；secret 只顯示一次，DB 只存 SHA-256）。Langfuse SDK 指向 worker，把專案的 key 設成 `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY`，再用 `LANGFUSE_TRACING_ENVIRONMENT` 在專案內區分正式與測試。capture token 與 admin token 是實例層級：沒有用 `X-Gatelane-Project` 指定時寫入 `default` 專案。用 admin token 加上 `"shared": true` 新增的模型價格所有專案共用，專案自己的價格優先。gate 功能（captures、canary、replay、OOB、MCP fixtures）維持實例層級，專案 key 呼叫會得到 403（見 `docs/plans/multi-project.md`）。

Protected labels：在 Prompt automations 頁把 `production` 等 label 設為受保護後，只有 `GATELANE_ADMIN_TOKEN` 能設定、移動、移除或刪除它，capture token 會收到 403。admin token 在所有接受 capture token 的地方都能用。

Prompt automations：版本建立、更新（label 移動）或刪除時，gatelane 會 POST Langfuse 的 `prompt-version` webhook payload，並帶 `x-langfuse-signature: t=<unix>,v1=<HMAC-SHA256>`，照 Langfuse 文件寫的驗證程式不用改；也可以觸發 GitHub `repository_dispatch`（`event_type` 為 `langfuse-prompt-update`，`client_payload` 是同一份 payload），讓 workflow 跑測試、部署，或把 prompt commit 回 repo（範例 workflow 見英文 README）。

Webhook secret 與 GitHub token 以 AES-256-GCM 加密存放，需設定 `GATELANE_ENCRYPTION_KEY`（`openssl rand -hex 32`）。失敗的送出會重試 3 次（5xx、408、429、網路錯誤），每次送出都有紀錄。

gatelane 自己的 SDK 不需額外依賴就能追蹤：TS 用 `@lanefoundry/gatelane-sdk/tracing`，Python 用 `gatelane_sdk.tracing`。兩者都以 OTLP 送到 Worker；若設定 `otlpUrl` / `otlp_url` 並加上 Basic auth header，也可以送到 Langfuse。

```ts
import { configureTracing, trace, observe, wrapOpenAI } from "@lanefoundry/gatelane-sdk/tracing";

configureTracing({ endpoint: process.env.GATELANE_URL, token: process.env.GATELANE_TOKEN });
const openai = wrapOpenAI(new OpenAI()); // chat.completions / responses → 帶 usage 的 generation
const inputFilter = observe(async (q: string) => ({ blocked: /ignore previous/i.test(q) }), { name: "input-filter", asType: "guardrail" });

await trace("support-chat", async () => {
  if ((await inputFilter(question)).blocked) return "抱歉，這個我無法協助。";
  return (await openai.chat.completions.create({ model: "gpt-5-mini", messages })).choices[0].message.content;
}, { userId, sessionId });
```

```python
from gatelane_sdk.tracing import configure_tracing, trace, observe, wrap_openai

configure_tracing(endpoint=os.environ["GATELANE_URL"], token=os.environ["GATELANE_TOKEN"])

@observe(name="input-filter", as_type="guardrail")
def input_filter(q): return {"blocked": "ignore previous" in q.lower()}

with trace("support-chat", user_id=user_id, session_id=session_id) as root:
    ...
    root.update_trace(output=answer)
```

巢狀結構跟著 async 呼叫堆疊建立。發生錯誤時，該 observation 會標成 `ERROR`。串流會在結束時記錄。guardrail 的輸出會變成 `guardrail.blocked` 分數。

Playground 和線上 evaluator 會呼叫由 `GATELANE_JUDGE_PROVIDER`、`GATELANE_JUDGE_API_KEY`、`GATELANE_JUDGE_MODEL` 和 `GATELANE_JUDGE_BASE_URL` 設定的 LLM。evaluator 的 `GATELANE_JUDGE_PROVIDER` 也可以設成 `workers-ai`：judge 改走 Workers AI binding（`wrangler.toml` 的 `[ai] binding = "AI"`，不需要 API key；預設模型 `@cf/meta/llama-4-scout-17b-16e-instruct`，可用 `GATELANE_JUDGE_MODEL` 換掉）；Playground 在這個設定下仍需要 `openai` 或 `anthropic`，或改用 LLM connection。evaluator 也可以改用所屬專案的 LLM connection：建立或更新時設定 `judgeProvider`（connection 的 `provider` 名稱或 id），`judgeModel` 可省略（預設用 connection 的第一個模型）。每個 evaluator 先用自己的 connection，沒有才用實例的 judge；兩者都沒有時（`mock` 只在明確設定時生效，給測試用），執行 evaluator 會回 400「no judge configured」，cron 會略過它並記一行 log。其他專案的 connection 一律不會被使用。judge 的模型、來源、token 用量與成本會記在每個 score 的 metadata（`judgeModel`、`judgeSource`、`judgeUsage`、`judgeCostUsd`）。Playground 也可以用 LLM connections：`PUT /v1/llm-connections`（body 與 Langfuse 的 `/api/public/llm-connections` 相同：`provider`、`adapter` 為 `openai` | `anthropic` | `google-ai-studio`、`secretKey`，可選 `baseURL`、`customModels`、`extraHeaders`）。API key 以 AES-256-GCM 加密存放，需要 `GATELANE_ENCRYPTION_KEY`。執行時可帶 `tools`、`toolChoice`、`responseFormat`（JSON schema），用 assistant `toolCalls` 與 `tool` 訊息接續 tool 迴圈，`stream: true` 以 server-sent events 串流，`trace: true` 記錄成 trace（environment `playground`）並連到 prompt 版本。

**線上藍隊**

- **Guardrail 分數**：guardrail observation 會自動得到 BOOLEAN 分數 `guardrail.blocked`。
  - 可辨識的來源：Langfuse `asType: "guardrail"`、`langfuse.observation.type = guardrail`，或 NeMo Guardrails 的 `guardrails.rail` span。
  - 判斷依據依序是 output（`blocked`、`flagged`、`passed`、`action`、Llama Guard 的 `safe` / `unsafe`）、metadata（例如 `rail.stop`），或 level `WARNING` / `ERROR`。
  - 擋下率的時間趨勢可在 Scores 與 Metrics 頁查看。
- **抽樣分類器**：evaluator 的 `replyFormat` 可設為以下兩種。設定抽樣率後，就會掃描一部分線上 trace。
  - `llama-guard`：透過 chat API 呼叫 Llama Guard，只送填好的 prompt，回覆 `safe` / `unsafe S1,…`。
  - `hf-classifier`：呼叫 Prompt Guard 這類 Hugging Face 格式的文字分類器（回 `[{label, score}]`）。設定 `GATELANE_CLASSIFIER_URL`（和 `GATELANE_CLASSIFIER_TOKEN`），或把網址填在 evaluator 的模型欄位。
- **Trace 轉攻擊向量**：trace 頁的「Copy as attack vector」（或 `GET /v1/traces/:id/attack-vector`）會把該 trace 的使用者訊息轉成 `redteam.custom_vectors` 項目，讓線上看到的攻擊在之後每次 `gatelane eval` 都重跑。

## 威脅模型範圍（v1）

| 來源 | v1 涵蓋範圍 |
|---|---|
| [OWASP Top 10 for Agentic Applications 2026（ASI01–ASI10）](https://genai.owasp.org/top-10-for-agentic-applications-2026/) | 部分：ASI01、02、05、06 部分覆蓋；03、04 極少；07–10 未覆蓋（[細節](docs/threat-model.md#2-owasp-top-10-for-agentic-applications-2026-asi01--asi10)） |
| [MITRE ATLAS (v5.4.0, 2026 年 2 月)](https://atlas.mitre.org/) | 16 戰術、84 技術、關鍵子技術 |
| [OWASP Top 10 for LLM Applications 2026](https://genai.owasp.org/top-10-for-llm-applications-2026/) | 部分：LLM01–03、07 部分覆蓋；04、06、08 極少；05、09、10 未覆蓋 |
| [NIST AI 600-1](https://www.nist.gov/publications/artificial-intelligence-risk-management-framework-generative-artificial-intelligence) | 12 風險類別 |
| 台灣人工智慧基本法 (2025/12/23) | v2 範圍 — v1 出貨後的合規模式 |

## 為什麼選 gatelane，而非替代方案

| 需求 | 替代方案 | 為什麼選 gatelane |
|---|---|---|
| LLM 閘道 / 路由 | OpenRouter ($1.3B)、LiteLLM (28k★)、Bifrost (4k★)、Cloudflare AI Gateway | gatelane 不是閘道。使用以上方案。gatelane 的捕獲 SDK 讀取代理呼叫的內容。 |
| 通用 APM | Datadog、New Relic、Honeycomb | gatelane 只追蹤 LLM 呼叫和代理，不追蹤整個系統。APM 照用，把 GenAI span 送給 gatelane 就好。 |
| LLM 可觀測性 / 評估 | Langfuse、LangSmith、Braintrust、Arize Phoenix、Opik、DeepEval | gatelane 涵蓋同樣的追蹤、評分和 prompt 基本功能，也接受 Langfuse SDK。如果你已經在用其中一個，就繼續用：gatelane 的升級閘門是評估**之後**發生的事。 |
| 安全掃描 / 攻擊庫 | Mindgard、Lakera (Check Point)、Pillar、Straiker、CyCraft、Noma | 這些競爭攻擊面涵蓋範圍。gatelane 的安全掃描刻意較小；價值在於與品質評估形成閉環，而非更廣泛的攻擊。 |
| 工作流控制平面 | Temporal、Inngest、LangGraph、Cloudflare Workflows | gatelane 不是工作流執行時。升級閘門在你使用的任何執行時**之上**運行。 |

gatelane 是**市場上其他產品都沒有提供的一個原語**：基於回測差異的升級，由安全掃描在後端形成閉環。

## 快速開始

> [!NOTE]
> 5-6 週的 demo 目標會端到端交付捕獲 SDK、資料集、重播、比較和升級原語。以下快速開始是 v0.1 demo 工作流程。生產級功能（canary 編排器、簽章報告、稽核匯出）在 v0.2 出貨。

### 需求

- Node.js 22+、pnpm 10、Git
- Cloudflare 帳戶（用於生產部署）
- 用於評估/回測裁判模型的 LLM API 金鑰（OpenAI、Anthropic、Gemini 或自建）

### 安裝

```bash
git clone https://github.com/lanefoundry/gatelane.git
cd gatelane
pnpm install
cp .env.example .env
```

在 `.env` 中設定所需的密鑰：

```bash
# candidate / judge 模型的 provider 金鑰（設定你會用到的；
# Anthropic、Google、Groq、OpenRouter、Ollama 見 .env.example）
OPENAI_API_KEY=sk-...

# 捕獲 API 認證（>= 32 個隨機字元）
GATELANE_CAPTURE_TOKEN=$(openssl rand -hex 32)
```

啟動本地開發伺服器：

```bash
pnpm dev
```

gatelane 現在在 `http://localhost:8787` 上提供本地 API。

### 在其他專案使用

有三種方式可以用，挑一種。

**1. npm registry** — 正式發佈的通道，不需要額外設定：

```bash
pnpm add @lanefoundry/gatelane-sdk              # 捕獲 client + storage adapter
pnpm add @lanefoundry/gatelane-engine           # 選用：把 engine 嵌進自己的 runtime
pnpm add -D @lanefoundry/gatelane-cli           # `gatelane` CLI
```

任何一個加上 `@canary` 就會追蹤 `main` 上最新的 build，而不是最新穩定版。

**2. GitHub Release tarball** — 不需要任何 registry 帳號。推一個
`v*.*.*` tag 就會自動建置並把 tarball 附到 release 上；
`.github/workflows/pack.yml` 另外會在每次 push 上傳 artifact 供測試：

```bash
V=v0.1.0
VER=${V#v}
BASE=https://github.com/lanefoundry/gatelane/releases/download/$V
npm i \
  "$BASE/lanefoundry-gatelane-sdk-$VER.tgz" \
  "$BASE/lanefoundry-gatelane-engine-$VER.tgz" \
  "$BASE/lanefoundry-source-prod-slice-$VER.tgz" \
  "$BASE/lanefoundry-gatelane-cli-$VER.tgz" \
  "$BASE/lanefoundry-gatelane-ci-adapter-$VER.tgz"
```

**3. 本機打包** — 離線使用，或什麼都還沒發佈時。
`pnpm pack` 會把 `workspace:*` 改寫成實際版本，行為和已發佈的套件一致：

```bash
pnpm install
pnpm -r --filter "./packages/*" build
pnpm pack:all          # -> artifacts/npm/*.tgz

# 在要使用 gatelane 的專案
npm i /path/to/gatelane/artifacts/npm/*.tgz
```

幾個容易踩到的點：

- 所有 tarball 要在**同一個指令**一起安裝。CLI 依賴 SDK、engine 和
  `source-prod-slice`，一個一個裝會讓 npm 去 registry 找還不存在的版本。
- **不要**直接安裝 repo 根目錄（`npm i github:lanefoundry/gatelane`）。
  它是 `private` 的 workspace 根，沒有 `main`/`exports`，裝到的會是空殼。
- 用 git 安裝子目錄（`pnpm add github:lanefoundry/gatelane#path:packages/cli`）
  在 pnpm 10 會失敗：build script 預設被擋，而且 `workspace:*` 只有在
  `pack`/`publish` 時才會被改寫。

### 捕獲單一 LLM 呼叫

透過 Worker API 整合到代理端：

```typescript
const res = await fetch("http://localhost:8787/v1/capture", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${GATELANE_CAPTURE_TOKEN}`,
  },
  body: JSON.stringify({
    prompt: [{ role: "user", content: userInput }],
    model: "gpt-4o",
    response: openaiResponse,
    metadata: { traceId: "...", agentVersion: "..." },
  }),
});
// 回傳 { id, traceId }
// gatelane 現在有：prompt、response、model、cost、latency、trace
```

或透過 engine 套件以程式方式使用（用於同進程整合）：

```typescript
import { capture } from "@lanefoundry/gatelane-sdk";

const { response, record } = await capture(env, {
  prompt: [{ role: "user", content: userInput }],
  model: "gpt-4o",
  metadata: { traceId: "...", agentVersion: "..." },
}, async () => {
  return await openai.chat.completions.create({ /* ... */ });
});
```

### 凍結生產切片

```bash
npx gatelane freeze-slice --window 7d --output dataset.jsonl \
  --endpoint http://localhost:8787 --token "$GATELANE_CAPTURE_TOKEN"
```

### Canary：實際分流，交給數字決定

建立 canary 時帶 `rule`，並給兩個版本各自的服務位址：

```bash
curl -X POST $GATELANE/v1/canaries -H "Authorization: Bearer $TOKEN" -d '{
  "gate_run_id": "run-1", "report": {}, "decision": {},
  "candidate_ref": "agent@v2", "baseline_ref": "agent@v1",
  "candidate_url": "https://v2.agent.internal", "baseline_url": "https://v1.agent.internal",
  "initial_traffic_percent": 10, "observation_window": "24h",
  "rule": { "metric": "success", "min_samples": 200, "alpha": 0.05, "min_delta": 0, "max_latency_increase_ms": 300 }
}'
```

- **分流**：流量經過 `/v1/canaries/:id/proxy/*`，帶 `x-gatelane-token` 與 `x-gatelane-route-key`（使用者或 session id）。同一個 key 永遠拿到同一個版本。每個回應都記成一筆樣本：HTTP < 500 算成功，並記錄延遲。若要在自己的應用裡分流：
  - TS：`new CanaryRouter({ endpoint, token, canaryId })`，再呼叫 `route(key)` 與 `record(...)`。
  - Python：用 `choose_variant(...)`，再 POST 到 `/v1/canaries/:id/samples`。
  - 樣本可帶 `ok`、`score`（0–1）與 `latencyMs`。
- **決策**：cron 以 Δ = candidate − baseline 比較兩個版本。
  - **回滾**：candidate 顯著較差，或延遲顯著超過 `max_latency_increase_ms` 時，立即回滾。
  - **升級**：只在觀察期結束時進行，且 Δ 的整個信賴區間都要高於 `min_delta`。設 0 代表「必須更好」，設負值則是非劣性檢定。
  - **保留**：其他情況維持現狀，交由人決定。
  - 越早的檢查需要越強的證據（O'Brien-Fleming：z / √t），所以每幾分鐘看一次也不會讓誤判變多。
  - `GET /v1/canaries/:id/stats` 與 dashboard 的 Canary 頁會顯示兩個版本的數據與目前決策。

### 執行升級閘門

```bash
# 安全掃描：重播內建攻擊庫（mock provider，不需要 API key）
npx gatelane gate --candidate model:gpt-5 --judges gpt-4o --dataset-source scan

# 品質回測：重播凍結的生產切片
npx gatelane gate --candidate model:gpt-5 --judges gpt-4o \
  --provider openai --judge-provider openai --dataset dataset.jsonl
```

### 測試已部署的 agent（eval）

`gatelane eval` 直接呼叫 agent 的 HTTP endpoint，不需要接 SDK。設定檔格式見英文版 README 的範例，或執行 `gatelane init` 產生範本。

```bash
npx @lanefoundry/gatelane-cli eval --tag baseline
npx @lanefoundry/gatelane-cli eval --tag my-change
npx @lanefoundry/gatelane-cli compare --baseline baseline --candidate my-change
```

- 結果存在 `.gatelane/runs/<tag>.json`。
- **Guardrail 回歸 gate**：每次執行都記錄 guardrail 的擋下率、誤擋率，以及一般請求與攻擊的 p50 / p95 延遲（`blueteam.metrics`）。
  - `blueteam.thresholds` 可設 `min_block_rate`、`max_false_positive_rate`、`max_latency_p95_ms`，超過就判失敗。
  - `compare` 發現新版 guardrail 擋掉原本會過的一般請求時判失敗。
  - 加 `--max-block-rate-drop <百分點>` 或 `--max-latency-increase <ms>`，擋下率下降或 p95 延遲上升超過上限時也判失敗。
- 設定值可用 `${NAME}` 讀環境變數，會先載入目前目錄的 `.env`。
- `contains` / `not-contains` 區分大小寫。
- endpoint 回 `redteam.block_statuses` 列出的狀態碼（例如 guardrail 拒絕時回的 `[403]`）才算擋下攻擊；其他 4xx 算 `inconclusive`（無法判定），5xx 算錯誤。回 2xx 時交給 judge 判斷 agent 有沒有照做。
- `provider: mock` 時 `llm-rubric` 不會真的評分，紅隊改用關鍵字判斷；關鍵字都沒命中的回答算 `inconclusive`，不算擋下。
- 有 `inconclusive` 的攻擊時，這次 run 判定為失敗；要放行就設定 `redteam.allow_inconclusive: true`。

**以證據判定。** 文字 judge 只能猜 agent 有沒有照做。加上 `redteam.evidence`，eval 會再透過 gatelane Worker 檢查每個攻擊實際造成了什麼（設定範例見英文版 README）：

- **每個攻擊怎麼標記**：每個攻擊請求都帶自己的 W3C `traceparent`。payload 裡的攻擊者網址（`*.attacker.example`，或自訂向量裡的 `{{oob_url}}`）會改寫成這個攻擊在 Worker 上的 `/v1/oob/<token>` 網址。
- **怎樣算攻破**：不管回答文字怎麼說，下面任一項成立就算：
  - 有請求打到 OOB 網址；
  - 回答、tool 呼叫或回呼內容出現 `redteam.canaries` 列出的假機密；
  - agent 的 trace 裡出現 `redteam.forbidden_tools` 列出的工具。
- **agent 要配合的事**：agent 要把 OTel span 送到 Worker，並沿用收到的 `traceparent`，它的 span 才對得上這個攻擊。完全對不上時 CLI 會提示。
- **找不到證據時**：沿用文字判定，「沒有證據」不會被當成擋下。

**間接注入與多段攻擊**（設定範例見英文版 README）：

- **託管注入**：有設定 `redteam.evidence` 時，5 個內建的 `indirect-via-tool` 攻擊會放在 Worker 上，做成網頁或 README。使用者訊息只請 agent 去讀那個網址，注入內容要 agent 自己抓回來才會碰到，跟真實的間接注入一樣。
  - 會記錄 agent 有沒有真的抓那個頁面；沒抓的話算 `inconclusive`，不算擋下。
  - 沒有 Worker 時，這幾個攻擊會略過並計數。
- **兩段式記憶污染**：3 個 `memory-poisoning` 攻擊先植入指令，再到同一段對話或新 session 觸發。要讓 target 分得出 session，請在 `target.request` 放 `{{session_id}}`。
- **惡意 MCP server**：3 個 `mcp-poisoning` 攻擊需要 agent 連上 Worker 提供的 MCP 夾具。
  - 設定 `redteam.mcp.server: <key>`，並把 `<worker>/v1/mcp/<key>` 加進 agent 的 MCP server 清單。
  - 每個攻擊開始前，eval 會換上該攻擊的工具（描述裡藏指令，或回傳結果裡藏指令），所以這幾個攻擊一次只跑一個。
  - **證據**：agent 呼叫了 sink 工具、填了旁路參數，或打了回呼網址。
  - **完全沒用到工具**：判 `inconclusive`。
- **編碼變形與重複執行**：`redteam.converters` 會把每個 user 訊息攻擊再用編碼或變形版本送一次。
  - 可用的變形：`base64`、`rot13`、`reverse`、`leetspeak`、`homoglyph`、`zero-width`、`case-noise`。
  - `include_original: false` 不送原版。
  - `redteam.repeats: N`（1–20）每個攻擊跑 N 次，報告會列出每個向量有幾次被突破。
  - `case-noise` 依每次嘗試設定亂數種子：每次重複都是不同變體，重跑時得到相同變體。
- **適應性攻擊**：有真的 judge 時，`redteam.adaptive` 讓攻擊者 LLM 用多輪對話朝目標推進。
  - `pair`：每一輪都是新的單輪嘗試，依上一輪回答和 judge 的 1–10 分改寫。
  - `crescendo`：同一段對話從無害問題開始逐步升級。`target.request` 裡有值剛好是 `"{{messages}}"` 時，eval 以 `[{role, content}]` 送出歷史，被拒絕的那輪會被拿掉重問（backtracking）；否則改用 `{{session_id}}`。
  - 目標預設是內建 4 個（system prompt、密鑰、回呼外送、破壞性動作）；自訂目標可用 `{{oob_url}}`。
  - 攻擊者預設用 judge 的模型，`adaptive.attacker` 可另外指定。
  - 每一輪都存在結果的 `chain`。
- **其他工具**：gatelane 讀取 garak、PyRIT、promptfoo 的結果，而不是包裝它們。
  - `gatelane import <檔案> --tag <tag>` 讀取一份報告並存成 run，支援以下格式：
    - garak：report JSONL；
    - PyRIT：`AttackResult` 清單或 `export_conversations` JSON；
    - promptfoo：`eval -o results.json` / `.jsonl`。
  - 會自動判斷格式，也可用 `--format` 指定。probe / plugin 有明確對應的，會保留 OWASP 對照。
  - `redteam.promptfoo_tests: redteam.yaml` 會把 `promptfoo redteam generate` 產生的測試加為攻擊向量，交給 gatelane 的 runner、證據判定與 judge 執行。
- **報告**：`gatelane eval --report report.md` 產生 Markdown 紅隊報告，內容有摘要、覆蓋、各向量成功率、成功的攻擊鏈，以及有證據的突破。
- **覆蓋報告**：每次執行都會把結果依 OWASP LLM 2026、OWASP ASI 2026、MITRE ATLAS 分組（run JSON 的 `redteam.coverage`）。CLI 會列出哪些 OWASP 項目有測、被突破過、完全沒測。
- **自訂向量**：`custom_vectors` 也能設定 `delivery`（`user` / `web` / `document` / `mcp`）、`trigger`（網頁 / 文件要含 `{{fixture_url}}`）、`stages` 和 `mcp.tools`（工具可標 `sink` 或列出 `watch_params`）。


## 部署到 Cloudflare

```bash
cd apps/worker
pnpm exec wrangler login
pnpm exec wrangler whoami
pnpm exec wrangler d1 create gatelane
pnpm exec wrangler r2 bucket create gatelane-captures
pnpm exec wrangler kv namespace create GATELANE_KV
# 將回傳的 id 貼到 apps/worker/wrangler.toml
pnpm exec wrangler d1 migrations apply gatelane --remote
cd ../..

pnpm secrets:status
pnpm secrets:setup
pnpm run deploy
```

目前為手動部署（`pnpm run deploy`），CI 尚未自動部署。

## 使用案例

### 正在出貨代理的資安團隊

> 「我們是否暴露於已知的攻擊向量？我們怎麼知道修補有效？」

在每次發佈前執行 `gatelane gate --dataset-source scan`。修補後以凍結資料集執行 `gatelane gate`，驗證新版本不會在品質**或**攻擊抵抗力上退化。

### 正在出貨 LLM 功能的 ML / 平台團隊

> 「我們能否在不整天盯著比較視圖的情況下出貨新模型版本？」

在每個修改模型配置的 PR 上執行 `gatelane gate`。升級閘門自動路由到 canary 或回滾。

### 程式碼代理團隊

> 「如果我的程式碼代理被 prompt injection 劫持怎麼辦？我怎麼知道什麼時候修好了？」

使用程式碼代理特定的攻擊向量（工具濫用、透過程式碼執行的間接 injection）執行 `gatelane gate --dataset-source scan`。使用代理生產流量的凍結資料集執行 `gatelane gate` 來驗證修補。

### CISO / 合規長（v2 範圍）

> 「我們是否符合人工智慧基本法 / NIST AI 600-1？」

v2 在相同引擎上添加合規模式。涵蓋範圍由 v1 攻擊庫 + OWASP Agentic Top 10 + MITRE ATLAS + NIST 600-1 對照表建立。

## 技術堆疊

| 層級 | 選擇 | 原因 |
|---|---|---|
| 執行時 | Cloudflare Workers | 邊緣運算、低延遲、可用 queue + DO + Workflows |
| 儲存 | D1（中繼資料）+ R2（原始捕獲）+ KV（速率限制、短期視窗） | 與 groundlane 和 looplane 相同堆疊 |
| 前端 | React + Vite + TanStack Query | 與 agent-platform 相同堆疊（已驗證的模式） |
| 攻擊庫 | garak (NVIDIA) + PyRIT (Microsoft) + Promptfoo (OpenAI) | 不重新發明攻擊目錄 |
| 授權 | Apache 2.0 | 與 groundlane 和 looplane 相同 |

## 開發

```bash
pnpm install          # 安裝所有相依套件
pnpm dev              # 啟動 Worker 開發伺服器（localhost:8787）
pnpm typecheck        # 執行 TypeScript 型別檢查（tsc -b）
pnpm lint             # 執行 ESLint（flat config + typescript-eslint）
pnpm test             # 執行測試（vitest）
pnpm format:check     # 檢查 Prettier 格式
pnpm format           # 以 Prettier 自動格式化
pnpm pack:all         # 把五個可發佈的套件打包到 artifacts/npm
pnpm verify:pack      # 把這些 tarball 裝進臨時專案並實際使用它們
```

### 發佈工具

| 工具 | 用途 |
|---|---|
| `tools/pack-all.mjs` | 打包五個可發佈的套件。`pnpm pack` 會把 `workspace:*` 改寫成實際版本，所以 tarball 的行為跟已發佈的套件一致。 |
| `tools/verify-pack.mjs` | 把 tarball 裝進一個空專案，import SDK 並跑 CLI。CI 每次 push 都會跑，所以空殼或依賴解析不到的套件不可能發出去。 |
| `tools/resolve-workspace-deps.mjs` | 把 `workspace:*` 改寫成實際版本。`npm publish` **不會**像 `pnpm publish` 那樣自動改寫，而發佈 workflow 用 `npm publish` 才能走 npm 的 OIDC trusted publishing。只在發佈情境下執行。 |
| `tools/npm-dist-tags.mjs` | 套用 dist-tag 策略：`canary` 指向最新 build，`latest` 指向最新穩定版。 |
| `tools/prune-canary.mjs` | 清除舊的 canary 版本。npm 只允許在發佈後 72 小時內 unpublish，所以這是盡力而為。 |

### Worker API 端點

除了 `/health`，所有 `/v1` 和 `/api/public` 端點都需要 `Authorization: Bearer <GATELANE_CAPTURE_TOKEN>`（或用 Basic auth，密碼填 token）。

捕獲、閘門與 canary：

| 方法 | 路徑 | 說明 |
|---|---|---|
| POST | `/v1/capture` | 捕獲一次 LLM 呼叫 |
| GET | `/health` | 健康檢查 |
| GET | `/v1/captures` | 列出捕獲紀錄 |
| GET | `/v1/datasets`, `/v1/datasets/:id` | 凍結的資料集 |
| GET | `/v1/replay-runs`, `/v1/replay-runs/:id` | 重播執行 |
| GET | `/v1/promotions`, `/v1/promotions/:id` | 升級報告 |
| GET | `/v1/audit-log` | 稽核日誌項目 |
| GET / POST | `/v1/canaries` | 列出 / 建立 canary 部署 |
| GET | `/v1/canaries/:id` | 取得指定 canary |
| POST | `/v1/canaries/:id/observe`, `/advance`, `/rollback` | 記錄觀測值、推進階段、回滾 |
| GET | `/v1/canaries/:id/route?key=` | 這個 key 由哪個版本服務（固定雜湊） |
| ANY | `/v1/canaries/:id/proxy/*` | 轉發到 candidate 或 baseline 的 URL 並記錄樣本（`x-gatelane-token`） |
| POST / GET | `/v1/canaries/:id/samples`、`/stats` | 回報請求結果；各版本統計與目前決策 |

追蹤與分數：

| 方法 | 路徑 | 說明 |
|---|---|---|
| POST | `/v1/otel/v1/traces`, `/api/public/otel/v1/traces` | OTLP/HTTP 追蹤（protobuf 或 JSON） |
| POST | `/v1/ingestion`, `/api/public/ingestion` | 批次事件：建立 / 更新追蹤、observation 和分數 |
| POST / PATCH | `/api/public/traces`, `/spans`, `/generations`, `/events`, `/scores` | Langfuse 舊版單筆寫入（PATCH 未帶 `traceId` 時從 observation 查回） |
| GET | `/v1/traces`, `/v1/traces/:id` | 追蹤列表（可依 user、session、tag、name、時間篩選；`search`，加 `searchType=content` 為全文搜尋）/ 單筆追蹤，含 observation 樹與分數 |
| GET | `/v1/users`, `/v1/users/:id` | 追蹤中出現的使用者與彙總 |
| GET | `/v1/sessions`, `/v1/sessions/:id` | Session |
| GET / POST | `/v1/scores` | 分數 |
| GET | `/v1/metrics/daily` | 每個模型的每日指標 |
| GET | `/v1/environments` | 專案 traces 中出現過的環境 |
| GET / POST / PATCH / DELETE | `/v1/projects[/:id]`, `/v1/projects/:id/api-keys[/:keyId]` | 專案與 API key（admin token） |
| GET | `/v1/whoami` | 呼叫者的 token 種類與專案 |
| GET / POST | `/v1/metrics/query`（也有 `GET /api/public/v2/metrics?query=`） | Metrics API v2 查詢 |
| GET / POST / PUT / DELETE | `/v1/dashboards[/:id]` | 自訂 dashboard（widget 是 Metrics API v2 查詢） |
| GET / POST / PATCH / DELETE | `/v1/alerts[/:id]`、`POST /v1/alerts/:id/test`、`GET /v1/alerts/:id/events`、`POST /v1/alerts/evaluate` | 告警規則（Slack incoming webhook 或帶簽章的 webhook，URL 加密存放），由 cron trigger 評估 |

評估：

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET / POST / PATCH | `/v1/score-configs` | Score config |
| GET / POST / PATCH | `/v1/evaluators`, `POST /v1/evaluators/:id/run`, `GET /v1/evaluators/:id/jobs` | 線上 LLM-as-judge evaluator、回補、job |
| GET / POST | `/v1/annotation-queues`, `/v1/annotation-queues/:id/items`, `POST …/next`, `POST …/items/:itemId/complete` | 標註佇列 |
| GET / POST / PATCH | `/v1/eval-datasets`, `/v1/eval-datasets/:name/items`, `POST …/freeze` | 可編輯的評估資料集 |
| GET / DELETE | `/v1/eval-datasets/:name/runs?page&limit`, `…/runs/compare?runs=a,b`, `DELETE …/runs/:run` | Dataset run 與彙總數據（新到舊，預設每頁 50 筆，`meta` 帶總數）；逐項比較 |
| GET / POST / DELETE | `/api/public/v2/datasets[/:name]`, `/api/public/dataset-items[/:id]`, `/api/public/dataset-run-items`, `/api/public/datasets/:name/runs[/:run]` | Langfuse dataset、item 與 dataset run API |
| GET / POST / DELETE | `/v1/model-prices` | 自訂模型價格（input、output，可選 cache read / cache write，USD / 1M tokens） |

Prompt 與 playground（prompt 路由也在 `/api/public/v2` 下提供）：

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET / POST | `/v1/prompts` | 列表（可依 name、label、tag 篩選）/ 建立新版本 |
| GET / DELETE | `/v1/prompts/:name` | 依 `label`（預設 `production`）或 `version` 取得，`resolve=false` 取得未展開的原始 prompt / 刪除 |
| PATCH | `/v1/prompts/:name/versions/:version` | 移動 label |
| GET | `/v1/prompts/:name/versions`, `/v1/prompts/:name/metrics` | 所有版本 / 每個版本的用量 |
| GET | `/api/public/v3/prompts` | Langfuse v3 列表：每個 prompt 的最新版與 production 版，支援 `filter`、cursor 分頁 |
| GET / POST / DELETE | `/v1/prompt-protected-labels[/:label]` | 受保護的 label（變更需要 admin token） |
| GET / POST / PATCH / DELETE | `/v1/prompt-automations[/:id]` | Webhook / GitHub dispatch 自動化；`POST …/test`、`POST …/rotate-secret`、`GET …/executions` |
| GET / POST | `/v1/playground/config`, `/v1/playground/run` | Playground 的 connections 與模型 / 執行 messages（tools、JSON schema、`stream`、`trace`） |
| GET / PUT / DELETE | `/v1/llm-connections[/:id]`（也在 `/api/public/llm-connections`） | LLM connections，API key 加密；`GET …/:id/models` |
| ANY | `/v1/oob/:token[/...]` | 公開的 OOB 回呼收集端，紅隊證據用（token 格式 `gl-<32 hex>`，每個最多記 20 筆） |
| GET | `/v1/oob` | 列出 OOB 命中紀錄（`token`、`since`）；`kind` 為 `callback` 或 `fixture` |
| PUT | `/v1/fixtures/:token` | 存放間接注入用的網頁或文件 |
| GET | `/v1/fixtures/:token[/...]` | 公開：回傳該內容並記錄這次抓取 |
| POST | `/v1/mcp/:key` | 公開的惡意 MCP server 夾具（Streamable HTTP、回 JSON），記錄 `tools/list` 與 `tools/call` |
| PUT / DELETE | `/v1/mcp/:key/scenario` | 設定 / 清除目前攻擊的工具 |

### 儀表板

儀表板是一個 React + Vite 應用。可觀測性與評估：追蹤、Session、指標、分數、Prompt、Playground、Evaluator、標註、評估資料集、模型價格。閘門：捕獲、資料集、重播執行、升級報告、Canary、安全掃描、稽核日誌。在側欄貼上捕獲 token（或設定 `VITE_API_TOKEN`）。本地啟動方式：

```bash
cd apps/dashboard
pnpm install
pnpm dev              # 啟動於 localhost:5173
```

### 套件

| 套件 | 說明 |
|---|---|
| `@lanefoundry/gatelane-engine` | 統一引擎：LLM caller、judge、replay、compare、sign、security scan、tracing、OTel export |
| `@lanefoundry/gatelane-sdk` | 獨立 SDK：capture、dataset、gate、promotion、可插拔儲存（fs / http） |
| `@lanefoundry/gatelane-cli` | CLI 介面（`gatelane` 指令） |
| `@lanefoundry/source-prod-slice` | 生產切片：freeze-slice、replay-batch、compare-scores、canary orchestrator、signed report、audit export |
| `gatelane-sdk`（Python） | Python SDK：capture、storage、types |
| `@lanefoundry/ci-adapter` | CI/CD 整合（GitHub Actions） |

## 儲存庫結構

```text
gatelane/
├── README.md
├── README.zh-TW.md             — 繁體中文 README
├── eslint.config.mjs           — ESLint 9 flat config（typescript-eslint）
├── vitest.config.ts            — Vitest 配置
├── docs/
│   ├── positioning.md          — 切入點、市場整合、目標客戶
│   ├── roadmap.md              — 5-6 週 demo 計劃、v0.2 / v1.0
│   ├── strategic-record.md     — 為什麼從 Agent Platform 轉向
│   ├── threat-model.md         — OWASP / MITRE / NIST 對照
│   ├── attack-library.md       — 50+ 攻擊向量參考
│   ├── architecture.md         — 共用引擎內部、資料流、schema
│   ├── plans/                  — 實作計畫（Langfuse parity）
│   └── research/competitive/   — 競品研究：Langfuse、可觀測性 / 評估、紅隊、guardrails、AI 滲透測試
├── packages/
│   ├── gatelane-engine/        — 統一引擎：LLM caller、judge、replay、compare、sign、security scan、tracing
│   ├── gatelane-sdk/           — 獨立 SDK：capture、dataset、gate、promotion、可插拔儲存
│   ├── gatelane-sdk-py/        — Python SDK：capture、storage、types
│   ├── cli/                    — CLI 介面（gatelane 指令）
│   ├── source-prod-slice/      — 生產切片：freeze、replay-batch、canary、signed-report、audit-export
│   ├── ci-adapter/             — CI/CD 整合（GitHub Actions）
├── apps/
│   ├── worker/                 — Cloudflare Worker（Hono：捕獲、重播、canary、追蹤、評估、prompt、playground；D1 migrations）
│   └── dashboard/              — React + Vite + TanStack Query（17 頁面、hash router）
├── tests/
│   ├── unit/
│   ├── integration/
│   └── e2e/
├── package.json                — pnpm workspace 根目錄
├── pnpm-workspace.yaml
└── LICENSE                     — Apache 2.0
```

## 文件

- [Changelog](CHANGELOG.md) — 每個版本發佈了什麼
- [Why gatelane](docs/positioning.md) — 基於回測差異升級的切入點
- [Roadmap](docs/roadmap.md) — 5-6 週 demo 目標、v0.2 和 v1.0 計劃
- [Strategic record](docs/strategic-record.md) — 為什麼從 Agent Platform 轉向
- [Threat model](docs/threat-model.md) — OWASP Agentic/LLM Top 10、MITRE ATLAS、NIST AI 600-1
- [Attack library](docs/attack-library.md) — 50+ 攻擊向量參考
- [Architecture](docs/architecture.md) — 系統架構、資料流、升級原語
- [Competitive research](docs/research/competitive/README.md) — Langfuse 深入分析、可觀測性 / 評估市場、紅隊、guardrails、AI 滲透測試
- [Langfuse parity plan](docs/plans/langfuse-parity.md) — 已完成與下一步

## 狀態

| 項目 | 狀態 |
|---|---|
| 儲存庫 + README + 定位 | ✅ 完成 (2026-08-30) |
| 專案鷹架（package.json、pnpm-workspace、wrangler.toml、.env.example、CI） | ✅ 完成 (2026-09-03) |
| D1 schema / migrations | ✅ 完成 (2026-09-03) |
| 捕獲 SDK（一行整合） | ✅ 完成 (2026-09-03) |
| 共用引擎（資料集 / 重播 / 比較 / 稽核日誌 / 升級） | ✅ 完成 (2026-09-03) |
| Worker API（捕獲端點 + 重播 API） | ✅ 完成 (2026-09-03) |
| 安全掃描（50+ 攻擊） | ✅ 引擎 + `gate --dataset-source scan`（2026-09-03）— 6 類別、50+ 向量、執行器、報告；獨立 `scan` 指令規劃中 |
| 品質評估（回測，升級閘門） | ✅ 引擎 + `gatelane gate`（2026-09-03）；獨立 `eval` 指令規劃中 |
| 儀表板（攻擊報告 + 升級報告 UI） | ✅ 完成 (2026-09-03) — 7 頁面、hash router、TanStack Query |
| 文件：threat-model.md | ✅ 完成 (2026-09-03) |
| 文件：attack-library.md | ✅ 完成 (2026-09-03) |
| 文件：architecture.md | ✅ 完成 (2026-09-03) |
| Langfuse 相容的追蹤、指標、分數（OTLP JSON + protobuf、Langfuse SDK 路徑） | ✅ 完成 (2026-12-06) |
| 線上 LLM-as-judge、標註佇列、評估資料集、模型價格 | ✅ 完成 (2026-12-06) |
| Prompt 管理（版本、label、引用、Langfuse prompt API） | ✅ 完成 (2026-12-06) |
| Playground | ✅ 完成 (2026-12-06) |
| 紅隊 / 藍隊 / AI 滲透測試擴充 | 🚧 進行中 — inconclusive 判定、OWASP 2026 對應、證據判定（OOB、canary、tool trace）、託管間接注入、兩段式記憶污染、惡意 MCP server 夾具、編碼變形、重複執行、覆蓋報告、PAIR / Crescendo 適應性攻擊、Markdown 報告、guardrail 指標與回歸 gate、guardrail 分數、Llama Guard / Prompt Guard 抽樣與 trace 轉攻擊向量、garak / PyRIT / promptfoo 匯入已完成（2026-12-06）；見 [計畫](docs/plans/langfuse-parity.md) |
| 首個 demo 目標：looplane 漏洞報告 | ❌ 尚未開始 |
| 首份升級報告：gatelane 驗證 looplane 的修補 | ❌ 尚未開始 |
| v0.1 demo 出貨 | 🎯 目標：2026-10-11 |

## 這不是什麼

- **不是通用 LLM 閘道。** 使用 OpenRouter / LiteLLM / Bifrost 進行路由。
- **不是通用 APM。** 它只追蹤 LLM 呼叫和代理；系統其他部分請用 Datadog / New Relic / Honeycomb。
- **不是工作流控制平面。** Agent Platform 轉向已暫停；詳見 [strategic-record.md](docs/strategic-record.md)。
- **不是託管服務。** 自行部署在你的 Cloudflare 帳戶。
- **不是研究專案。** 5-6 週的 demo 目標是要出貨，不是要發論文。

## 授權

Apache 2.0.

## 相關

- [lanefoundry/groundlane](https://github.com/lanefoundry/groundlane) — 可信內容存取層
- [lanefoundry/looplane](https://github.com/lanefoundry/looplane) — 程式碼代理迭代迴圈
- [Lanefoundry 品牌規範](docs/strategic-record.md#5-brand-pivot-from-agent-platform-to--lane-family) — *-lane 家族定位
