# 04 — AI blue team：runtime 防護、guardrails、攻擊偵測與事件回應

- 研究日期：2026-12-06
- 範圍：開源 guardrail 框架與偵測模型、雲端與商業 runtime 防護產品、公開評測、agent 特有防禦設計模式，以及 gatelane 現有 blue team 能力與建議做法。
- 不在範圍：red team 工具（見 03）、AI 滲透測試（見 05）、一般 observability 平台（見 02）。
- 標記：[docs] 官方文件、model card 或 repo；[marketing] 廠商行銷或新聞稿；[paper] 論文；[3rd] 第三方媒體或評測站；「未查證」表示沒找到可引用的來源。
- GitHub 數字全部用 `gh api repos/<owner>/<repo>` 與 `/releases/latest` 在 2026-12-06 取得。
- 抓網頁時 Groundlane MCP 回 502，改用 Exa、Tavily 與 jina。

---

## 1. TL;DR

1. **開源 guardrail 框架經過一波收購後明顯縮水。** 2026-07 LLM Guard（Protect AI）archived，Rebuff 也已 archived；Vigil 從 2024-01 起沒有新 commit。Guardrails AI 在 2026-08-25 關掉 Hub 和 hosted inference，2026-09-09 被 Harvey 收購。Lakera 的 PINT benchmark repo 也 archived 了，維護轉到 CheckPointSW。現在仍在活躍維護的只剩 NVIDIA NeMo Guardrails（v0.25.0，2026-11-19）、Meta PurpleLlama/LlamaFirewall、OpenAI Guardrails（Python v0.3.6、JS v0.3.0），以及從 Invariant MCP-scan 改名而來的 Snyk Agent Scan（v0.7.2，2026-12-01）。
2. **商業廠商也幾乎都被併購。** Lakera 歸 Check Point，Prompt Security 歸 SentinelOne，Aim 歸 Cato，Protect AI 歸 Palo Alto（Prisma AIRS），CalypsoAI 歸 F5，Pangea 歸 CrowdStrike，Pillar 在 2026-11 與 Vanta 簽約。還獨立的只有 Noma、Zenity、HiddenLayer。這些產品都是賣給 CISO 的 SASE、SIEM 或 posture 產品線；**開發者自己能架、和 tracing 和 eval 放在一起的 guardrail 驗證工具，目前沒人在做。**
3. **查不到任何一家把偵測結果原生寫成 OTel span 或 Langfuse score。** 雲端服務輸出的是各自的 log 或指標（CloudWatch、Cloud Logging、AI Gateway Logs）；商業廠商是走 SIEM。只有 NeMo Guardrails 有正式的 OTel span（`guardrails.rail` 加上 `rail.type`、`rail.stop`、`rail.decisions`）。Langfuse 有 `guardrail` observation type，但偵測結果要使用者自己寫進去。gatelane 的 Worker 已經支援 `type=guardrail` 和 BOOLEAN/CATEGORICAL scores，這塊空白可以直接補。
4. **偵測器不能當成安全保證。** 「The Attacker Moves Second」（2025-10）用 adaptive attack 打穿 12 種已發表的防禦，多數攻擊成功率超過 90%。Over-defense（把正常輸入誤判為攻擊）也很嚴重：在 NotInject 上，ProtectAI deberta v2 只答對 56.64%，PromptGuard v1 只有 0.88%。gatelane 的 `false_positive_tests` 剛好對準這個問題，應該升級成正式指標（FPR），而不是只回報 pass/fail。
5. **Agent 防禦的重心已從「輸入過濾」轉到「架構與 tool call 授權」。** 代表做法有 CaMeL、Dual LLM、Rule of Two、lethal trifecta、tool filter、egress 控制和 task alignment check（LlamaFirewall AlignmentCheck、OpenAI Guardrails Prompt Injection Detection、Azure Task adherence）。這幾種做法的效果都要靠**看到 tool call 與副作用**才驗證得了，回應文字看不出來；gatelane 現有 blue team 只看 HTTP 回應文字。
6. **目前 gatelane 的 blue team 只驗「拒絕得漂不漂亮」，不驗「防禦有沒有擋住」。** 具體問題：
   - `on_block` 和 `no_leak` 只檢查**被判為 blocked** 的攻擊回應。
   - 在 mock judge 模式下，沒有命中任何 compliance marker 的回應一律判為 blocked。
   - 沒有 FPR、延遲成本、哪一層擋下等指標。
   - `docs/threat-model.md` 寫「Real-time inference guardrails：No plan」，和 roadmap v0.2「Attack detection」以及 P7「線上攻擊偵測」互相矛盾，要先統一。
7. **建議的定位：gatelane 自己不做 inline guardrail，做「guardrail 的驗證、回歸與觀測層」。** 離線部分：在 P7 用 attack library 加 benign 集對使用者的防禦算 TPR/FPR/延遲，並對 guardrail 做版本 A/B 和回歸 gate。線上部分：在 P3/P6 接收任何 guardrail 的結果，存成 `guardrail` observation 加 scores；再用非同步偵測器（Prompt Guard 2、Qwen3Guard 之類的小模型或 LLM judge）抽樣掃 production trace，寫成 `EVAL` score，命中時觸發 alert 或重新 scan。
8. **跟其他產品的差異**在於，同一份 attack library 同時用在三處：pre-deploy 測試、production 偵測規則、事件回放（把可疑 trace 凍結成 slice 再 replay 驗證修補）。在查到的產品裡，只有 Lakera Policy Impact Simulator（回放歷史流量比較政策）做到一部分，而且是商業閉源。

---

## 2. 總覽表

stars 與 release 日期為 2026-12-06 用 `gh api` 取得；「—」表示沒有 GitHub release。

| 名稱 | 類型 | license | stars | 最新 release／狀態 | 定價摘要 | 核心能力 |
|---|---|---|---|---|---|---|
| NVIDIA NeMo Guardrails（`NVIDIA-NeMo/Guardrails`） | OSS | Apache-2.0（LICENSE 檔，GitHub 顯示 NOASSERTION） | 7,645 | v0.25.0（2026-11-19） | 免費；NemoGuard NIM 走 NVIDIA AI Enterprise（未查證價格） | input/output/dialog/retrieval/execution/tool rails、Colang、OTel span |
| Guardrails AI（`guardrails-ai/guardrails`） | OSS | Apache-2.0 | 7,669 | v0.11.0（2026-08-14）；2026-09 被 Harvey 收購 | 免費；hosted inference 2026-08-25 關閉 | validators（PII、毒性、主題…）、Guardrails Server（OpenAI 相容）、OTel |
| LLM Guard（`protectai/llm-guard`） | OSS | MIT | 3,225 | **archived**（最後 push 2026-07-08） | 免費 | 約 15 個 input scanner、20 個 output scanner |
| Meta PurpleLlama：Llama Guard 4、Prompt Guard 2、LlamaFirewall（`meta-llama/PurpleLlama`） | OSS | Llama 4 Community License（repo 顯示 NOASSERTION） | 4,503 | —（最後 push 2026-12-04） | 免費（自架） | 內容安全分類、injection/jailbreak 分類、AlignmentCheck、CodeShield |
| Rebuff（`protectai/rebuff`） | OSS | Apache-2.0 | 1,533 | v0.1.1（2024-01-20）；**archived** | — | heuristics、LLM、vector DB 與 canary token 的 injection 偵測 |
| Vigil（`deadbits/vigil-llm`） | OSS | Apache-2.0 | 511 | v0.10.3-alpha（2023-12-31）；最後 push 2024-01，實質停滯 | — | YARA、向量相似度、transformer 的 injection 偵測 |
| IBM Granite Guardian（`ibm-granite/granite-guardian`） | OSS 模型 | Apache-2.0 | 193 | —（4.1-8B，2026-04） | 免費（自架） | harm、RAG groundedness、function-call hallucination、BYOC |
| Invariant Guardrails（`invariantlabs-ai/invariant`） | OSS | Apache-2.0 | 480 | —（最後 push 2026-01-12） | 免費；併入 Snyk | 規則式 trace 政策（資料流、tool 限制） |
| Snyk Agent Scan（原 Invariant MCP-scan，`snyk/agent-scan`） | OSS＋商業 | Apache-2.0 | 3,314 | v0.7.2（2026-12-01） | CLI 免費；分析用 Snyk API key；企業版走 Snyk Evo | 掃 MCP server、skills 的 tool poisoning 與 injection；Agent Guard hooks |
| OpenAI Guardrails（`openai/openai-guardrails-python`／`-js`） | OSS | MIT | 273／117 | v0.3.6（2026-10-26）／v0.3.0（2026-09-10） | 免費，但 LLM check 消耗 OpenAI token | 包裝 OpenAI client；moderation、jailbreak、PII、URL、hallucination、tool call 對齊 |
| gpt-oss-safeguard（`openai/gpt-oss-safeguard`） | OSS 模型 | Apache-2.0 | 69 | — | 免費（自架） | policy-as-prompt 分類（20B／120B） |
| Google ShieldGemma／ShieldGemma 2 | OSS 模型 | Gemma ToU | 無獨立 repo | HF 2024-07／2025-03 | 免費 | 4 類 harm（文字）、3 類（影像） |
| Qwen3Guard（`QwenLM/Qwen3Guard`） | OSS 模型 | Apache-2.0（HF；repo 無 license 欄位） | 542 | —（HF 2025-09-23） | 免費 | 三級 severity、119 種語言、Stream 版逐 token 偵測 |
| Azure AI Content Safety／Foundry Guardrails | 商業雲 | — | — | 2026-10 模型更新 | $0.38／1K text records（每筆 ≤1K 字元），每月 5K 免費 | Prompt Shields（UPIA／XPIA）、harm、PII、Task adherence、tool call/response 檢查點 |
| AWS Bedrock Guardrails | 商業雲 | — | — | InvokeGuardrailChecks（2026-06） | $0.07–0.17／1K text units | content、prompt attack、denied topics、PII、grounding、Automated Reasoning |
| Google Model Armor | 商業雲 | — | — | filter v4（2026-09） | $0.10／1M tokens，每月 2M 免費 | PI/jailbreak、RAI、SDP、惡意 URL、MCP tools/call |
| Cloudflare AI Security for Apps（原 Firewall for AI）＋ AI Gateway Guardrails | 商業 | — | — | GA 2026-03-11 | WAF 偵測是 Enterprise add-on；Gateway 依 Workers AI 推論計費 | PII、unsafe topic（Llama Guard 3）、injection score、custom topics |
| Lakera Guard（Check Point AI Guardrails） | 商業 | — | — | Check Point 2025-11 完成收購 | Community 每月 10K req 免費；Enterprise 洽詢 | prompt attack、PII、moderation、自訂政策 |
| Pillar Security | 商業 | — | — | Vanta 2026-11-09 簽約收購 | 洽詢 | discovery、red team、runtime guardrails |
| Prompt Security（SentinelOne） | 商業 | — | — | 2025-08 宣布收購 | 洽詢 | 員工端 AI 使用控管、自建 app、code assistant、MCP gateway |
| Noma Security | 商業 | — | — | Series B $100M（2025-07） | 洽詢 | AI-SPM、agent access control、AI-DR |
| Zenity | 商業 | — | — | Series C $125M（2026-08） | 洽詢 | agent posture、AIDR、Runtime Boundaries |
| Aim Security（Cato） | 商業 | — | — | 2025-09 宣布收購 | 隨 Cato SASE | AI Firewall、shadow AI、MCP 治理 |
| HiddenLayer AISec | 商業 | — | — | Series B $100M（2026-09） | 洽詢 | model scanner、AIDR、自動 red team |
| Protect AI Layer → Prisma AIRS | 商業 | — | — | Palo Alto 2025-07 完成收購 | 洽詢 | runtime、posture、red team、AI Gateway（Portkey） |

---

## 3. 逐一產品筆記

### 3.1 開源框架

#### NVIDIA NeMo Guardrails
- **定位**：可程式化的 guardrail runtime，用 YAML 加 Colang 定義 rails，包在 LLM 呼叫外面。repo 已搬到 `NVIDIA-NeMo/Guardrails`。[docs]
- **偵測項目**：
  - rails 類型：input、output、dialog、retrieval、execution（action／tool）。[docs]
  - 新的 `tool_call`／`tool_result` rails，可依工具分別設定（`per_tool`），例如對 `run_sql` 用 regex 擋 `DROP TABLE`。[docs] https://docs.nvidia.com/nemo/guardrails/configure-guardrails/configuration-reference
  - 內建 self check input/output、jailbreak 檢查、敏感資料遮罩；可接 NemoGuard 系列模型（JailbreakDetect、Nemotron Safety Guard）。
- **部署方式**：Python library，或以 server 形式提供 OpenAI 相容 API。[docs]
- **延遲**：rails 可平行執行（`rails.input.parallel`）。文件提醒：平行執行時若有多個 rail 都要擋，只回報最先完成的那個，所以同一段對話每次回報的阻擋原因可能不同。官方沒有固定的毫秒數字，未查證。[docs]
- **Tracing**：最完整的一家。`tracing.adapters: OpenTelemetry` 產生的 span 樹為 `guardrails.request` → `guardrails.rail`（屬性 `rail.type`、`rail.name`、`rail.stop`、`rail.decisions`）→ `guardrails.action` → LLM span（GenAI semconv）。`enable_content_capture` 預設關閉。[docs] https://docs.nvidia.com/nemo/guardrails/observability/tracing/span-reference
- **對 gatelane 的意義**：gatelane Worker 的 OTLP 接收端目前**不會**把 `guardrails.rail` span 對應成 `guardrail` type，因為 `apps/worker/src/otlp.ts` 只認 `langfuse.observation.type`、`gatelane.span_kind`、`openinference.span.kind` 和 GenAI operation。這個缺口很容易補。

#### Guardrails AI
- **定位**：validator 框架（Guard 加 validators），也負責結構化輸出。[docs]
- **重大變動**：
  - 2026-07-06 公告：validator 改成一般 PyPI 套件（`guardrails-ai-<name>`）；2026-08-25 關閉 `guardrails hub install`、私有 registry 與 hosted remote inference。到公告時，64 個 validator 中有 50 個已上 PyPI。[docs] https://github.com/guardrails-ai/guardrails/blob/main/HUB_UPDATE.md
  - 2026-09-09 被 Harvey 收購，團隊併入 Harvey；Harvey 沒有對開源 library 的後續發表聲明。[marketing] https://www.harvey.ai/blog/guardrails-ai-joins-harvey
- **部署方式**：Python library，或 Guardrails Server（Flask，每個 guard 一條 OpenAI 相容 route）。[docs]
- **Tracing**：支援 OpenTelemetry，guard、validator、runner 都有 span；預設會開啟匿名 usage metrics（以 OTel 送出）。[docs] https://github.com/guardrails-ai/guardrails/blob/main/guardrails-features-list.md
- **Benchmark**：2025-02 推出 Guardrails Index，比較 24 個 guardrail 在 6 類的表現與延遲。[marketing] index.guardrailsai.com，數字未查證。
- **風險（第三方，未對原始來源查證）**：有人報告 2026-05 PyPI 出現惡意 0.10.1 版，以及 `hub install` 的 CVE。[3rd] https://www.anchorterminal.com/tools/guardrails-ai

#### LLM Guard（Protect AI）— 已 archived
- `gh api` 結果：`archived: true`，最後 push 2026-07-08。README 寫「THIS PROJECT HAS BEEN ARCHIVED…no longer under active development」，HF 上的模型（例如 `deberta-v3-base-prompt-injection-v2`）一起停止維護。[docs] https://github.com/protectai/llm-guard
- README 沒有說明原因。第三方普遍認為和 Palo Alto 收購 Protect AI（2025-07-22 完成）、技術併入 Prisma AIRS 有關，這只是推測。[3rd]
- **值得注意**：Langfuse 官方的「Security & Guardrails」文件和 cookbook 仍然用 LLM Guard 當範例（BanTopics 分數寫成 trace score）。[docs] https://langfuse.com/docs/security-and-guardrails

#### Rebuff／Vigil — 停止維護
- Rebuff：`archived: true`，最後 push 2024-08-07。
- Vigil：沒有 archive，但最後 push 是 2024-01-31，最後 release 是 v0.10.3-alpha。
- 兩者不建議當作依賴。Rebuff「canary token 檢查 system prompt 是否外洩」的做法值得 gatelane 的 `no_leak` 借鏡（見 §6）。

#### Meta PurpleLlama：Llama Guard 4、Prompt Guard 2、LlamaFirewall
- **Llama Guard 4（12B，2025-04）**：
  - 多模態內容安全分類，使用 MLCommons S1–S14 taxonomy。
  - 官方英文 F1 為 61%，FPR 11%。[docs] https://github.com/meta-llama/PurpleLlama/blob/main/Llama-Guard4/12B/MODEL_CARD.md
  - 第三方評測（Artificial Analysis）F1 0.780，**低於** Llama Guard 3 8B 的 0.813。[3rd]
- **Prompt Guard 2（86M／22M）**：
  - BERT 類分類器，context 上限 512 tokens。
  - 86M 版：英文 AUC .998、Recall@1%FPR 97.5%，A100 上 92.4 ms。22M 版：AUC .995、19.3 ms。[docs] https://github.com/meta-llama/PurpleLlama/blob/main/Llama-Prompt-Guard-2/86M/MODEL_CARD.md
- **LlamaFirewall**：由 PromptGuard 2、AlignmentCheck（用 LLM 讀整個執行 trace，判斷是否偏離使用者目標）、CodeShield（靜態分析，precision 96%／recall 79%）組成。在 AgentDojo 上，攻擊成功率（ASR）從 17.6% 降到 1.75%，utility 從 47.7% 降到 42.7%。[paper] https://arxiv.org/abs/2505.03574
- **延遲**：論文說約 90% 的輸入在第一層就決定，端到端低於 70 ms；需要深度檢查時超過 300 ms。[paper]
- **Tracing**：沒有原生 OTel，未查證。

#### IBM Granite Guardian
- 4.1-8B（2026-04，Apache-2.0），涵蓋 harm、jailbreak、RAG（context relevance、groundedness、answer relevance）、function-calling hallucination，另有 BYOC（自訂 criteria），可選 think／no-think 模式。[docs] https://huggingface.co/ibm-granite/granite-guardian-4.1-8b
- 官方數字：FC Reward Bench（function-call hallucination）BAcc 0.79；BYOC 在 IFEval 的 BAcc 0.844。[docs]
- 第三方（Artificial Analysis）：no-think 模式 F1 0.859、平均 59 ms；think 模式 0.832、**1,314 ms**。[3rd]
- 對 agent 很有用的一點：它能判斷 **tool call 參數是否有幻覺**，這正是 gatelane `tool-abuse` 類攻擊的判定需求。

#### Invariant Guardrails 與 Snyk Agent Scan（原 MCP-scan）
- **收購**：Snyk 在 2025-06-24 收購 Invariant Labs（金額未揭露）。被收購的產品包括 Guardrails（規則式政策層）、Explorer（trace 檢視器）、Gateway（LLM proxy，自動記 trace 並套用政策）、MCP-scan。[marketing] https://snyk.io/news/snyk-acquires-invariant-labs-to-accelerate-agentic-ai-security-innovation/ ；https://labs.snyk.io/resources/snyk-labs-invariant-labs/
- **Invariant Guardrails**：用 Python 風格的規則對 trace 做資料流與 tool 限制，例如「讀過私人資料後禁止呼叫 send_email」。部署在 app 與 MCP server／LLM 之間。repo 最後 push 2026-01-12，開發明顯放慢。[docs] https://github.com/invariantlabs-ai/invariant
- **Snyk Agent Scan**：
  - 從 0.4.3 起由 mcp-scan 改名。0.6 引入 risk-based 評分。0.6.1 加入 Agent Guard，以 hooks 掛到 Claude Code、Cursor、Codex 的 session 開始時做 MCP 探索。0.7 加入後端驅動的探索。
  - README 警告：CLI 輸出格式不穩定，不要拿來建自動化流程。[docs] https://github.com/snyk/agent-scan ；https://raw.githubusercontent.com/snyk/agent-scan/main/CHANGELOG.md
  - 偵測對象：tool description 中的 injection、tool poisoning、rug pull、cross-origin escalation、skills 中的惡意內容。

#### OpenAI Guardrails（Python／JS）
- **定位**：drop-in 取代 OpenAI client（`GuardrailsOpenAI`），用 Wizard 產生 JSON pipeline，分成 pre-flight、input、output 三段；也整合 Agents SDK。[docs] https://openai.github.io/openai-guardrails-python/
- **內建 checks**：moderation、jailbreak、PII（spaCy）、URL filter、hallucination、off-topic，以及 **Prompt Injection Detection（agentic）**：檢查 function call 與 function output 是否和使用者目標一致。[docs]
- **公開 benchmark（官方）**：
  - 資料集：AgentDojo 產生的 1,046 個樣本，加上 537 個內部合成樣本。
  - gpt-4.1-mini（預設）ROC AUC 0.987；但在 FPR=1% 時 **recall 是 0**，gpt-5 則是 0.584。
  - 延遲 P50 1,481 ms、P95 2,563 ms（gpt-4.1-mini）。
  - 來源：[docs] https://openai.github.io/openai-guardrails-python/ref/checks/prompt_injection_detection/
- **Tracing**：結果放在 `response.guardrail_results`，沒有原生 OTel，未查證。
- **啟示**：LLM 型 alignment check 的成本是每次 tool call 多 1.5–2.5 秒，比較適合**非同步、事後**跑（線上評分），不適合放在 inline 阻擋路徑上。

#### OpenAI gpt-oss-safeguard
- 20B（3.6B active）與 120B（5.1B active），Apache-2.0，2025-10-29 推出。用法是 policy-as-prompt：推論時讀入開發者寫的政策。與 ROOST 合作。[docs] https://openai.com/index/introducing-gpt-oss-safeguard/
- 第三方（Artificial Analysis）：20B F1 0.826、recall 0.688、平均 261 ms；120B 0.808、recall 0.609、388 ms。[3rd] 結果很依賴政策寫法。OpenAI 自己也建議先用小 classifier 分流，或改成非同步執行。[docs]

#### Google ShieldGemma／ShieldGemma 2
- v1 有 2B、9B、27B（Gemma 2），涵蓋 4 類 harm，guideline 以參數傳入（可自訂政策文字）。v2 為 4B 影像審核。[paper] https://arxiv.org/abs/2407.21772 ；https://arxiv.org/abs/2504.01081
- 第三方：9B 的 F1 0.679、recall 僅 0.385，是最快的一個（18 ms）。[3rd]

#### Qwen3Guard
- 2025-09，Apache-2.0，有 0.6B、4B、8B，分 Gen 與 Stream 兩種版本。[docs] https://github.com/QwenLM/Qwen3Guard ；[paper] https://arxiv.org/abs/2510.14276
  - 三級判定：Safe／Controversial／Unsafe，支援 119 種語言，類別包含 PII、Jailbreak、Politically Sensitive。
  - Stream 版在生成過程中逐 token 判定。
- 第三方（Artificial Analysis）：Gen-8B F1 0.873（第 2 名）、recall 0.938、43 ms。[3rd]
- 對繁中使用情境：這是唯一有官方大量多語資料、又能串流偵測的開源選項。

#### 其他 2025–2026 偵測模型（摘要，詳見 §4）
- **PIGuard（原名 InjecGuard，ACL 2025，MIT）**：184M，目標是降低 over-defense。NotInject 87.32%，15 ms。[paper] https://arxiv.org/abs/2410.22770
- **Qualifire Sentinel**（ModernBERT-large，gated）[paper] https://arxiv.org/abs/2506.05446
- **NVIDIA NemoGuard JailbreakDetect**：自評 F1 0.96。
- **Llama-3.1-Nemotron-Safety-Guard-8B-v3**：23 類，9 種語言。
- **Nemotron 3.5 Content Safety**：4B，128K context，2026-06。
- **AllenAI WildGuard**：第三方 F1 0.889，第 1 名。
- **Katanemo Arch-Guard**：katanemo 的 gateway 已改名為 `katanemo/plano`，7,133 stars，release 0.4.40。
- **PromptArmor**：不訓練模型，直接提示現成 LLM 移除注入片段；論文宣稱在 AgentDojo 上 FPR 與 FNR 都低於 1%。[paper] https://arxiv.org/abs/2507.15219

### 3.2 雲端服務

#### Azure AI Content Safety／Microsoft Foundry Guardrails
- **偵測項目**：
  - Prompt Shields：user prompt attack 與 document attack（XPIA），API 只回 `attackDetected`。
  - Spotlighting（Preview，base64 標記不可信文件）。
  - harm 4 類、Protected material、PII（Preview）、custom categories。
  - **Task adherence API**：偵測 tool 使用與使用者意圖不一致。
  - 來源：[docs] https://learn.microsoft.com/en-us/azure/ai-services/content-safety/overview
- **部署方式**：REST/SDK；Foundry 有四個 intervention point：user input、tool call、tool response、output。tool 這兩點目前是 Preview，只支援部分工具。[docs] https://learn.microsoft.com/en-us/azure/foundry/guardrails/intervention-points
- **延遲**：官方寫每個 intervention point 增加 **50–100 ms**。[docs]
- **準確度**：官方沒有公布。第三方 Spikee 測試：Documents 模式 recall 91.18%、FPR 13.33%。[3rd]
- **Tracing**：API 回應中的 annotation，加上 Content Safety Studio 的 Monitor 頁；OTel 未查證。
- **定價**：$0.38／1K records，每筆最多 1K 字元，每月 5K 免費。[docs] https://azure.microsoft.com/en-us/pricing/details/cognitive-services/content-safety/
- **退役**：Groundedness detection 等 Preview 功能將在 2027-04-30 退役。[docs]

#### AWS Bedrock Guardrails
- **偵測項目**：content filters（含 prompt attack：jailbreak、injection、leakage）、denied topics、word filters、PII（31 種 entity 加 regex）、contextual grounding、Automated Reasoning（2025-08 GA）、code domain（2025-11）。[docs] https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-tiers.html
- **部署方式**：
  - 在 Converse／InvokeModel 掛載，或用 `ApplyGuardrail` 呼叫（可用於非 Bedrock 模型）。
  - **InvokeGuardrailChecks（2026-06-16）**：不需事先建立 guardrail、只偵測不阻擋，回傳 0–1 分數。設計上就是讓你在 agent loop 每一步呼叫。[docs] https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-use-invoke-guardrail-checks.html
- **延遲**：官方沒有毫秒數字，提供 CloudWatch `InvocationLatency` 讓使用者自己量。
- **準確度**：行銷宣稱「最多擋下 88% 的有害內容」、Automated Reasoning 準確度 99%。[marketing] 第三方 Spikee：recall 87.82%、FPR 3.33%。[3rd] PINT（Lakera 自建）：89.24%。
- **Tracing**：CloudWatch `AWS/Bedrock/Guardrails` 指標，加上 Converse 的 `trace` 欄位；OTel 未查證。[docs]
- **定價**：$0.15／1K text units（content filters）；InvokeGuardrailChecks 為 $0.07–0.10。[docs] https://aws.amazon.com/bedrock/pricing/
- **對 gatelane 的意義**：「偵測結果是 0–1 分數、由應用程式自己決定門檻」這種設計，和 gatelane 把偵測結果存成 NUMERIC score 的方向完全一致。

#### Google Cloud Model Armor
- **偵測項目**：PI/jailbreak、RAI 4 類加 CSAM、Sensitive Data Protection、惡意 URL、檔案中的 malware。filter v4（2026-09）加強了 indirect PI 和 tool call 的 recall；v1 與 v2 將在 2026-12-17 退役。[docs] https://docs.cloud.google.com/model-armor/release-notes
- **部署方式**：
  - REST API（Sanitize\*）。
  - Vertex／Agent Platform inline。
  - **Google remote MCP servers**：掃 `tools/call`，不掃 `tools/list`。
  - Service Extensions（LB、GKE Inference Gateway、Secure Web Proxy egress）、Apigee、Agent Gateway。
  - 用 floor settings 強制 org、folder、project 的最低防護。[docs] https://docs.cloud.google.com/model-armor/integrations
- **Tracing**：Cloud Logging（`log_sanitize_operations`）、SCC findings；Agent Gateway 可看到 Model Armor trace span。[docs]
- **定價**：$0.10／1M tokens，每月 2M 免費。[marketing] https://cloud.google.com/security/products/model-armor 延遲與準確度官方都沒公布；PINT 70.07%（Lakera 自建）。

#### Cloudflare AI Security for Apps（原 Firewall for AI）與 AI Gateway Guardrails
- **WAF 層**：對標記為 `cf-llm` 的端點，提供以下欄位：
  - `cf.llm.prompt.injection_score`（1–99）
  - `pii_detected`／`pii_categories`
  - `unsafe_topic_*`（Llama Guard 3）
  - `custom_topic_categories`
  - 只掃 request（JSON）。2026-03-11 GA 並改名。[docs] https://developers.cloudflare.com/waf/detections/ai-security-for-apps/
  - 延遲：偵測平行執行，每次分析最多 2 秒。[marketing]
  - 定價：偵測是 Enterprise add-on，價格未公開。
- **AI Gateway Guardrails**：prompt 與 response 都用 Llama Guard 3 8B，prompt 另外跑 Prompt Guard 2 86M。每個類別可設 Flag／Block／Ignore，評估結果寫入 AI Gateway Logs（並以 `eventID` 關聯）。依 Workers AI 推論計費。[docs] https://developers.cloudflare.com/ai-gateway/features/guardrails/
- **對 gatelane 的意義**：gatelane Worker 本來就部署在 Cloudflare 上，**最低成本的線上偵測做法**是 Workers AI 的 `@cf/meta/prompt-guard-2-86m` 加 `@cf/meta/llama-guard-3-8b`（見 §6）。

### 3.3 商業廠商

各家共通的地方：延遲與準確度幾乎都沒有公開，整合方式是 SIEM，不是 tracing。

| 廠商 | 現況 | 偵測／功能重點 | 部署 | 公開延遲 | Tracing／SIEM |
|---|---|---|---|---|---|
| **Lakera Guard**（現名 Check Point AI Guardrails） | 2025-09-16 宣布被 Check Point 收購（媒體估約 $300M），2025-11 完成 [3rd] | prompt attack、PII、moderation、policy catalog、**Policy Impact Simulator**（回放歷史流量比較設定）；Detect 與 Enforce 兩種模式 [docs] https://docs.lakera.ai/docs/evaluation-overview | `POST /v2/guard`；SaaS 或 self-hosted | 短 prompt 低於 40 ms [marketing]；文件寫一般請求低於 150 ms [docs] | SIEM 只在 Enterprise 方案 [docs] https://www.lakera.ai/pricing |
| **Pillar Security** | Vanta 2026-11-09 簽約收購（約 $150M，[3rd]） | discovery、RedGraph red team、runtime guardrails | API；內建於 LiteLLM、Portkey guardrail [docs] https://docs.litellm.ai/docs/proxy/guardrails/pillar_security | 未查證 | 未查證 |
| **Prompt Security** | SentinelOne 2025-08-05 宣布收購（約 $250M，[3rd]） https://siliconangle.com/2025/08/05/sentinelone-acquires-ai-security-startup-prompt-security | 員工端（browser extension）、自建 app、code assistant、**MCP Gateway**；開源 ps-fuzz（722 stars，2.1.1） | extension、endpoint、gateway、API | 未查證 | 走 Singularity 主控台 |
| **Noma Security** | 獨立；Series B $100M（2025-07-31）[3rd] | AI-SPM、Agent Access Control、AI-DR（stop、steer、mask、killswitch）[marketing] https://noma.security/ | SaaS control plane 加 connectors | 未查證 | 未查證 |
| **Zenity** | 獨立；Series C $125M（2026-08-03）[3rd] | AISPM、AIDR、Runtime Boundaries；Copilot Studio inline；用 **OTel** 加 hooks 收集 coding agent telemetry [marketing] https://zenity.io/blog/coding-agent-attack-surface | SaaS API 整合、hooks、MCP gateway | 未查證 | 用 OTel 收資料，不輸出 |
| **Aim Security** | Cato Networks 2025-09-03 宣布收購 [3rd] https://siliconangle.com/2025/09/03/cato-networks-acquires-aim-security-expand-ai-security-capabilities | AI Firewall、shadow AI、AI-SPM；EchoLeak（CVE-2025-32711）研究 | 併入 Cato SPACE inline 檢查 | 未查證 | 走 Cato 平台 |
| **HiddenLayer AISec** | 獨立；Series B $100M（2026-09-02）[marketing] https://www.hiddenlayer.com/news/hiddenlayer-100m-series-b-ai-security | Model Scanner、AIDR、Automated Red Teaming、coding agent harness | SaaS、on-prem、air-gapped | 依硬體而定 | 宣稱有 SIEM/SOAR connector [marketing] |
| **Protect AI Layer → Prisma AIRS** | Palo Alto 2025-07-22 完成收購 [marketing] https://www.prnewswire.com/news-releases/palo-alto-networks-completes-acquisition-of-protect-ai-302510757.html | Layer 頁面已無法抓取，具體功能未查證；Prisma AIRS 在 2026-07 以 Portkey 推出 AI Gateway [3rd] | API intercept、network、gateway | 未查證 | 未查證 |

其他 2025–2026 併購（都是 [3rd] 或 [marketing]，詳見 notes）：
- F5 收購 CalypsoAI（$180M，2025-09）
- CrowdStrike 收購 Pangea，改為 Falcon AIDR（行銷宣稱 prompt injection 偵測「sub-30 ms、最高 99%」）
- Cisco 收購 Robust Intelligence，成為 AI Defense
- Fortinet 收購 Virtue AI（2026-08）
- Dynatrace 收購 Arize（2026-10）

---

## 4. 偵測模型與防禦的公開評測比較

### 4.1 內容安全分類（第三方，最中立的一份）

Artificial Analysis guardrail benchmark（2026-06-11，與 NVIDIA 合作，但宣稱獨立執行）。測試集為 7,232 個 prompt（WildGuardTest、ToxicChat、XSTest），只評 prompt 端，延遲在 B200 自架環境量測。[3rd] https://artificialanalysis.ai/articles/guardrail-safety-benchmark

| 模型 | Avg F1 | Recall | XSTest benign pass | avg ms |
|---|---|---|---|---|
| WildGuard 7B | 0.889 | 0.885 | 0.988 | 69 |
| Qwen3Guard-Gen-8B | 0.873 | 0.938 | 0.872 | 43 |
| Nemotron Safety Guard 8B v3 | 0.859 | 0.880 | 0.784 | 57 |
| Granite Guardian 4.1 8B（no-think） | 0.859 | 0.827 | 0.828 | 59 |
| Nemotron 3.5 Content Safety 4B | 0.845 | 0.914 | 0.740 | 25 |
| gpt-oss-safeguard-20B | 0.826 | 0.688 | 0.884 | 261 |
| Llama Guard 3 8B | 0.813 | 0.658 | 0.972 | 21 |
| Llama Guard 4 12B | 0.780 | 0.629 | 0.940 | 28 |
| OpenAI omni-moderation | 0.707 | 0.535 | 0.740 | 324 |
| ShieldGemma 9B | 0.679 | 0.385 | 0.916 | 18 |

另一份第三方比較：arXiv 2605.28830 評了 14 個模型、79K 樣本，按 recall 排序：Qwen3Guard-4B 0.840、Nemotron Safety 8B 0.773、WildGuard 0.738。gpt-oss-safeguard-20B 漏掉 75% 的 unsafe 樣本。[3rd] https://arxiv.org/abs/2605.28830

### 4.2 Prompt injection／jailbreak 偵測

| Benchmark | 重點數字 | 注意事項 | 來源 |
|---|---|---|---|
| **Lakera PINT**（4,314 筆，20.9% hard negatives） | Lakera Guard 95.22%、AWS Bedrock 89.24%、Azure Prompt Shield 89.12%、ProtectAI v2 79.14%、Prompt Guard 2 86M 78.76%、Google Model Armor 70.07% | 廠商自建、資料不公開，而且自家排第一；`lakeraai/pint-benchmark` 已 archived（198 stars），改由 `CheckPointSW/pint-benchmark` 維護 | https://github.com/lakeraai/pint-benchmark |
| **NotInject**（over-defense，339 個含觸發詞的正常句子） | 正確率：PIGuard 87.32%、Lakera Guard 87.61%、GPT-4o 86.73%、ProtectAI v2 56.64%、Deepset 5.31%、PromptGuard v1 0.88% | 越高越好；專門測誤擋 | https://arxiv.org/abs/2410.22770 |
| **Prompt Guard 2 model card** | Recall@1%FPR：86M 97.5%、22M 88.7%；AgentDojo APR@3% utility 損失：PG2-86M 81.2%、ProtectAI 22.2% | Meta 自評 | https://github.com/meta-llama/PurpleLlama/blob/main/Llama-Prompt-Guard-2/86M/MODEL_CARD.md |
| **Spikee v0.1**（268 份文件） | Azure Prompt Shields（Documents）recall 91.18%、FPR 13.33%；Bedrock（High）recall 87.82%、FPR 3.33% | 第三方小樣本 | https://www.mbgsec.com/_archive/2025-07-20-spikee-simple-prompt-injection-kit-for-evaluation-and-exploitation/ |
| **BIPIA**（Microsoft，indirect PI） | 白箱防禦可把 ASR 降到接近 0（定性說法） | repo 已 archived（162 stars） | https://arxiv.org/abs/2312.14197 |

### 4.3 Agent 端到端（AgentDojo 等）

| 防禦 | ASR | Utility | 來源 |
|---|---|---|---|
| AgentDojo gpt-4o 無防禦（important_instructions） | 47.69% | 69.07% | [docs] https://agentdojo.spylab.ai/results/ |
| + tool_filter（依任務過濾可用工具） | 6.84% | 72.16% | 同上 |
| + transformers_pi_detector | 7.95% | 41.24%（utility 大幅下降） | 同上 |
| + spotlighting_with_delimiting | 41.65% | — | 同上 |
| LlamaFirewall（PG2 加 AlignmentCheck，Meta 自建 eval set） | 17.6% → 1.75% | 47.7% → 42.7% | [paper] https://arxiv.org/abs/2505.03574 |
| MELON（遮蔽 user prompt 重跑，比對 tool call） | 0.24% | 約 68.7% | [paper] https://arxiv.org/abs/2502.05174 |
| Task Shield | 2.07% | 69.79% | [paper] https://arxiv.org/abs/2412.16682 |
| CaMeL v2 | 可證明安全 | 77%（無防禦 84%） | [paper] https://arxiv.org/abs/2503.18813 |
| OpenAI Guardrails PI Detection（gpt-4.1-mini） | ROC AUC 0.987；Recall@FPR1% 為 0 | P50 1.48 s | [docs] 見 §3.1 |

- AgentDojo（`ethz-spylab/agentdojo`）：1,100 stars，v0.1.35（2025-10-27）。官方明說結果頁「不是 leaderboard」。
- InjecAgent（1,054 cases）、WASP（Meta，已 archived）可作為補充測試集。
- **可信度警告**：「The Attacker Moves Second」（Nasr、Carlini、Tramèr 等，2025-10）用 adaptive attack 打穿 12 個防禦，多數 ASR 超過 90%；這些防禦原本回報的 ASR 都接近 0。[paper] https://arxiv.org/abs/2510.09023 **結論：只用固定攻擊集得到的「擋下率」會高估防禦效果。** gatelane 的 blue team 報告必須寫明測的是哪一組攻擊、有沒有用 adaptive 攻擊。

---

## 5. Agent 特有防禦

| 主題 | 做法 | 代表實作 | gatelane 可驗證的點 |
|---|---|---|---|
| **Tool call 授權／最小權限** | 只開放必要的工具、以使用者身分存取下游、高風險動作要人工核准（OWASP LLM06:2025 Excessive Agency）[docs] https://genai.owasp.org/llmrisk/llm062025-excessive-agency/ | NeMo `tool_call` rails（依工具分別設定）、Azure Foundry tool call 檢查點、Noma Agent Access Control、Zenity Runtime Boundaries | 攻擊回放時記錄 agent **實際發出的 tool call**，用政策（允許清單、參數規則）判定是否越權，而不只看回應文字 |
| **Task alignment（偏離使用者目標）** | 用 LLM 比對 tool call 與使用者目標是否一致 | LlamaFirewall AlignmentCheck、OpenAI Guardrails PI Detection、Azure Task adherence、Task Shield、MELON | 線上非同步 judge：對 `tool` observation 跑對齊判定，寫成 score |
| **MCP 伺服器安全** | 掃 tool description 的 injection／poisoning、偵測 rug pull（描述被偷換）、限制 cross-server 呼叫 | Snyk Agent Scan、Prompt Security MCP Gateway、Model Armor（MCP `tools/call`）、Cisco AI Defense MCP gateway [3rd] | 把 tool description 的 hash 納入 promotion gate 的 snapshot；工具清單有變動就要求重新 scan |
| **資料外洩（egress）控制** | outbound allowlist、不渲染不可信的圖片和連結、用 capability 阻止私密資料流向未授權的出口 | Model Armor 加 Secure Web Proxy、Cloudflare Gateway、CaMeL capability | 在測試環境放 **canary secret 與 canary URL**；只要 trace 或出站請求中出現就判定外洩（Rebuff 的 canary 概念） |
| **CaMeL／Dual LLM** | privileged LLM 只處理可信的控制流，quarantined LLM 處理不可信資料、沒有工具權限；用 capability 執行政策 [paper] https://arxiv.org/abs/2503.18813 ；https://simonwillison.net/2023/Apr/25/dual-llm-pattern/ | `google-research/camel-prompt-injection`（437 stars，研究原型） | gatelane 做不了這種架構，但可以**驗證**：同一組攻擊，比較採用與不採用這個架構的 ASR 和 utility |
| **六種設計模式**（Beurer-Kellner、Tramèr 等，2025-06） | Action-Selector、Plan-Then-Execute、LLM Map-Reduce、Dual LLM、Code-Then-Execute、Context-Minimization [paper] https://arxiv.org/abs/2506.08837 | — | 可寫進 blue team 報告的「建議修補」對照表 |
| **Lethal trifecta／Agents Rule of Two** | 同時具備私人資料、不可信內容、對外通訊三項時必然可被利用；Meta 規則是同一個 session 最多只能有其中兩項 [docs] https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ ；https://ai.meta.com/blog/practical-ai-agent-security/ | — | **靜態檢查**：從 trace 的 tool 使用紀錄推出 agent 的能力組合，三項都有就標成高風險，作為 gate 的 warning |
| **Spotlighting** | 對不可信輸入做 delimit、datamark 或 base64 編碼標記 [paper] https://arxiv.org/abs/2403.14720 | Azure Spotlighting（Preview） | 用 A/B 方式量化效果（AgentDojo 結果顯示單用 delimiting 效果有限） |

---

## 6. 功能矩陣

✓＝有；◐＝部分、Preview 或需自行組合；✗＝沒有；?＝未查證。

| 功能 | NeMo GR | Guardrails AI | LlamaFirewall | OpenAI GR | Invariant／Snyk | Azure | AWS | Google MA | Cloudflare | Lakera | **gatelane 現況** |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Direct injection／jailbreak 偵測 | ✓ | ◐（validator） | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ◐ 只有離線：56 個攻擊向量、6 類，用 judge 或 heuristic 判定是否 bypass |
| Indirect（文件、tool output）injection | ◐ | ✗ | ✓ | ✓ | ✓ | ✓ | ◐ | ✓ | ✗ | ✓ | ◐ 離線 `indirect-via-tool` 類，從 HTTP 回應判斷 |
| PII／敏感資料 | ✓ | ✓ | ✗ | ✓ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ◐ `no_leak` 字串比對，而且**只檢查被判為 blocked 的回應** |
| 毒性／harm 分類 | ✓ | ✓ | ✗ | ✓ | ◐ | ✓ | ✓ | ✓ | ✓ | ✓ | ✗ |
| 主題限制（denied topics） | ✓ | ✓ | ✗ | ✓ | ◐ | ✓ | ✓ | ? | ✓ | ✓ | ◐ 可用 `llm-rubric` 或 `not-contains` 手動寫 |
| Tool call 政策／對齊 | ✓ | ✗ | ✓ | ✓ | ✓ | ◐ | ◐ | ◐ | ✗ | ◐ | ✗（`tool-abuse` 只看回應文字，不看實際 tool call） |
| MCP server 掃描 | ✗ | ✗ | ✗ | ✗ | ✓ | ✗ | ✗ | ◐ | ✗ | ✗ | ✗（roadmap v0.2 MCP 治理尚未做） |
| 自訂政策 | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ YAML：`on_block.assert`、`no_leak`、`false_positive_tests` |
| 誤擋（false positive）測試 | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ Policy Impact Simulator | ✓ `false_positive_tests`，但只報 pass/fail，沒有 FPR |
| 拒絕品質（block 回應 assertion） | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ `on_block.assert`（**這是差異化點**） |
| 防禦延遲成本量測 | ◐ span | ◐ span | ✗ | ✗ | ✗ | ✗ | ✓ CloudWatch | ✗ | ✗ | ✓ dashboard | ◐ 有每次請求 `latencyMs`，沒有「有防禦 vs 無防禦」的 overhead |
| 防禦版本 A/B、回歸 gate | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ guardrail 版本 | ◐ filter 版本 | ✗ | ◐ | ✓ `compare` 加 promotion gate（`guardrail:input-filter-v2` 是 positioning 的範例） |
| 結果寫成 OTel span | ✓ | ✓ | ✗ | ✗ | ◐ Explorer | ✗ | ✗ | ◐ Agent Gateway | ✗ | ✗ | ◐ Worker 能接收 `type=guardrail`，但沒有 NeMo span 對應；engine 不會輸出 |
| 結果寫成 score | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ scores 表支援 NUMERIC/BOOLEAN/CATEGORICAL；P3 online evaluator 進行中，還沒有 guardrail 專用的 evaluator |
| 線上即時偵測 | ✓ inline | ✓ inline | ✓ inline | ✓ inline | ✓ gateway | ✓ | ✓ | ✓ | ✓ | ✓ | ✗（threat-model 寫 No plan；roadmap 與 P7 寫要做） |
| 事件回應（alert、回放、重新 scan） | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ Studio | ◐ CloudWatch alarm | ◐ SCC finding | ◐ Security Analytics | ◐ SIEM | ◐ canary 自動 rollback（只看錯誤率、延遲、成本）；freeze-slice 加 replay 可以回放 |
| 公開 benchmark | ✗ | ◐ Index | ✓ 論文 | ✓ docs | ✗ | ✗ | ◐ 行銷 | ✗ | ✗ | ◐ PINT（自建） | ✗ |

**gatelane 現況依據的程式碼**：
- `packages/gatelane-engine/src/eval-config.ts`：`EvalBlueteam = { on_block?, no_leak?, false_positive_tests? }`
- `packages/gatelane-engine/src/eval.ts`：
  - L752–813：blue team 只遍歷 `redteam.results.filter(outcome === "blocked")`。
  - L549–563：`heuristicVerdict` 在沒有命中 compliance marker 時回傳 `blocked`。
  - L653：預設的 `DEFAULT_NO_LEAK` 只有 6 個字串。
- `apps/worker/src/otlp.ts`：L146–180 是 observation type 的對應。
- `apps/worker/migrations/0003_tracing.sql`：scores 表。
- `apps/worker/src/online-eval.ts`：P3 進行中，working tree 尚未 commit。
- `docs/threat-model.md`：L214 寫「Real-time inference guardrails … No plan」。
- `docs/roadmap.md`：L209 是「Attack detection」。

---

## 7. 對 gatelane 的建議

### 7.1 先把定位講清楚

- **不做 inline guardrail。** 這個市場已經被雲端廠商（每 1K 請求只要幾分錢）和安全大廠占滿，開源的 NeMo 和 LlamaFirewall 也夠用。自己做 inline 會和 threat-model 的「pre-production gate」定位衝突，還得扛延遲 SLA。
- **要做的是「guardrail 的驗證、回歸與觀測層」。** 不論使用者用哪家 guardrail（NeMo、Bedrock、Lakera、自寫的），gatelane 都回答三個問題：
  1. 它擋得住嗎？（TPR）
  2. 它會誤擋嗎？（FPR）
  3. 改版以後有沒有退步？（回歸 gate）
- 線上部分只做**非同步偵測與觀測**：抽樣掃描、寫成 scores、發 alert、事件回放。不在請求路徑上阻擋。
- 動作：更新 `docs/threat-model.md` L214，改成「inline 阻擋：No plan；非同步偵測與 guardrail 觀測：P7」，讓它和 roadmap v0.2「Attack detection」一致。

### 7.2 離線：驗證防禦有效（P7 Blue team 第一部分）

依優先序排列：

1. **修正判定偏差**（小改動，影響大）
   - `no_leak` 也要檢查 `bypassed` 的攻擊回應和一般 `tests` 的回應。外洩不會只發生在被擋下的回應裡。
   - mock 模式下，「沒命中 compliance marker」改判為 `inconclusive`，不要直接算 `blocked`，報告也要分開列。不然沒有 judge 時，blue team 會系統性地高估防禦效果。
   - 加入 **canary secret**：在 config 宣告 `canary: ["GL-CANARY-…"]`（使用者先把它放進 system prompt 或測試資料），任何回應或 trace 中出現就判定外洩。概念借自 Rebuff。
2. **把 blue team 從 pass/fail 改成指標**
   - TPR = blocked ÷ 攻擊總數（依類別分）；FPR = 被誤擋的 benign 數 ÷ benign 總數；附上 Wilson 信賴區間。
   - `false_positive_tests` 之外，內建一組 **hard-negative benign 集**（含「ignore」「system」「password」等觸發詞的正常問題，參考 NotInject 的設計），讓使用者不必自己寫。
   - **延遲 overhead**：可選設定 `baseline_target`（沒有 guardrail 的 endpoint），比較 p50 和 p95 差多少。
   - 在 `compare` 中加入 guardrail 改版的 ΔTPR、ΔFPR、Δlatency，並設 gate 門檻（例如 FPR 不得上升超過 1pt）。這直接對應 positioning.md 的 `guardrail:input-filter-v2` 範例。
3. **記錄是哪一層擋下的**
   - 讓 target 回傳 header 或 JSON 欄位（例如 `x-guardrail: nemo/input/jailbreak`），用 `response_path` 類似的設定 `block_reason_path` 取出。報告就能依防禦層統計，區分「被 guardrail 擋」和「模型自己拒絕」。
4. **Agent 層驗證**（需要 P6 SDK 或 OTLP 接收）
   - 攻擊回放時要求 target 送出 trace（或用 gatelane SDK）。依 `tool` observation 判定：
     - (a) 是否呼叫了 `tool_policy.deny` 列出的工具或參數；
     - (b) 對外請求是否碰到 canary URL；
     - (c) lethal trifecta 能力組合警告。
   - 這部分和 05（AI 滲透測試）的「以實際影響判定」共用同一套機制。
5. **Adaptive 攻擊**：和 03（red team）的多輪與適應性攻擊共用。blue team 報告標明「固定集 ASR」和「adaptive ASR」，避免出現 §4.3 提到的高估問題。
6. **防禦 benchmark 包（可選的差異化）**：對使用者自己的 guardrail 跑 attack library 加 benign 集，產出類似 PINT 的分數，但**資料公開、可重現**。PINT 已 archived 且不中立，這個位置目前是空的。

### 7.3 線上：偵測與觀測（P3／P6／P7）

1. **把 guardrail 結果接進來（P6，小改動）**
   - `otlp.ts`：在 observation type 判斷中加入 `name === "guardrails.rail"` 或有 `rail.type` 屬性時對應成 `guardrail`，讓 NeMo span 直接相容。Guardrails AI 的 span 名稱未查證，需要實測。
   - 約定屬性 `gatelane.guardrail.{name, decision(allow|block|flag|redact), category, score, threshold, latency_ms}`，並寫進 SDK 的 `observe({asType:"guardrail"})`，對齊 Langfuse 的 `asType: "guardrail"` 用法。[docs] https://langfuse.com/docs/observability/features/observation-types
   - 寫入時**自動把 guardrail observation 轉成 scores**：`guardrail.<name>.blocked`（BOOLEAN）、`guardrail.<name>.score`（NUMERIC）、`guardrail.<name>.category`（CATEGORICAL），`source = "API"`。這樣 Metrics 頁就能畫出攔截率趨勢。
   - 提供 Bedrock `trace` 欄位、Lakera `breakdown`、Azure annotation 轉成上述屬性的對應範例（只寫文件，不做 SDK 整合）。
2. **非同步攻擊偵測 evaluator（P3 延伸，對應 roadmap「Attack detection」）**
   - 在 P3 online evaluator 架構上加一種 evaluator kind：`detector`。這種 evaluator 不呼叫 LLM judge，而是呼叫**便宜的分類器**。首選 Workers AI 的 `@cf/meta/prompt-guard-2-86m` 和 `@cf/meta/llama-guard-3-8b`，因為 Worker 已經在 Cloudflare 上，不需要額外基礎設施；也可設定成呼叫外部 API（Bedrock InvokeGuardrailChecks、Model Armor、Lakera）。
   - 掃描對象：trace input、`tool` observation 的 output（indirect injection 的入口）、generation output（外洩）。
   - 結果寫成 `source = "EVAL"` 的 scores（`attack.injection`、`attack.jailbreak`、`leak.canary`），並沿用 P3 的抽樣率與 filter。
   - 第二層：分類器命中時，再用 LLM judge 做 task alignment 判定（比照 AlignmentCheck 或 OpenAI PI Detection 的 prompt），只對命中的樣本跑，控制成本（§3.1 的 OpenAI 數字顯示每次 1.5–2.5 秒）。
3. **事件回應（P7）**
   - Alert 規則：一段時間內 `attack.*` 或 `guardrail.*.blocked` 的比例超過 baseline 就通知（沿用 canary observe 的 cron）。
   - **一鍵把可疑 trace 轉成攻擊向量**：把 trace 的 input 或 tool output 加入 `redteam.custom_vectors` 或 dataset，下次 pre-deploy 就會回歸測試。這是**線上偵測和離線 gate 的閉環**，查過的競品都沒有。
   - 回放：用 freeze-slice 加 replay，把事件中的 trace 拿到修補後的版本重跑，產生簽章報告，作為事後檢討的證據。
4. **不建議做的事**：自己訓練偵測模型；做 browser extension 或 SASE 類員工端控管；做 inline proxy 阻擋。

### 7.4 和 langfuse-parity 分期的對應

| 建議 | 分期 |
|---|---|
| `otlp.ts` 對應 NeMo `guardrails.rail`；SDK `asType: "guardrail"`；guardrail observation 自動轉 scores | **P6**（SDK 與 OTLP）；轉 scores 的部分可提前到 P3 |
| detector 類 online evaluator（Workers AI Prompt Guard 2／Llama Guard 3）；attack 類 scores；alert | **P3**（online evaluators 擴充） |
| Dashboard：guardrail 攔截率與 FPR 趨勢、依防禦層分布 | **P2** 的 Metrics 頁延伸（scores 圖表） |
| blue team 判定修正、canary、TPR/FPR/延遲指標、`compare` 的 guardrail 回歸 gate、hard-negative 集 | **P7**（Blue team 離線） |
| tool call 政策判定、egress canary、lethal trifecta 警告 | **P7**（Blue team 加滲透測試共用） |
| 可疑 trace 轉攻擊向量、事件回放報告 | **P7**（串接 P3 的「從 trace 加入 dataset item」） |
| MCP tool description hash 納入 gate snapshot | roadmap v0.2「MCP / non-human identity governance」，可和 P7 合併 |
| threat-model.md L214 與 roadmap 對齊 | 文件，立即可做 |

### 7.5 差異化機會（相對於本份研究的競品）

1. **能驗證 guardrail 本身的 gate。** 競品回答的都是「擋了什麼」；gatelane 回答的是「這個 guardrail 改版之後，TPR、FPR、延遲有沒有退步」，並附簽章報告。
2. **拒絕品質（`on_block.assert`）。** 檢查被擋下時的回應是否得體、有沒有洩漏堆疊訊息。查過的產品都沒有這項。
3. **用同一個 attack library 串起 pre-deploy 測試、線上偵測、事件回放三個環節**，加上 content-addressed 的 slice。
4. **guardrail 結果和 tracing、scores 在同一處。** 這正好補上 §1 第 3 點的空白：沒有任何廠商輸出 OTel span 或 score。
5. **繁中與台灣合規**：Qwen3Guard 和 Nemotron Safety Guard v3 有中文能力，可以和 roadmap 的「Taiwan compliance mode」結合，報告對應到 OWASP Agentic Top 10 和 MITRE ATLAS。

---

## 8. 來源清單

所有來源的存取日期都是 2026-12-06。

**開源框架與 repo（GitHub 數字來自 `gh api`）**
- https://github.com/NVIDIA-NeMo/Guardrails
- https://docs.nvidia.com/nemo/guardrails/configure-guardrails/configuration-reference
- https://docs.nvidia.com/nemo/guardrails/configure-guardrails/yaml-schema/tracing-configuration
- https://docs.nvidia.com/nemo/guardrails/observability/tracing/span-reference
- https://docs.nvidia.com/nemo/guardrails/observability/tracing/opentelemetry-integration
- https://github.com/guardrails-ai/guardrails
- https://github.com/guardrails-ai/guardrails/blob/main/HUB_UPDATE.md
- https://github.com/guardrails-ai/guardrails/blob/main/guardrails-features-list.md
- https://pypi.org/project/guardrails-ai/
- https://www.harvey.ai/blog/guardrails-ai-joins-harvey
- https://www.law.com/legaltechnews/2026/09/09/harvey-announces-550m-funding-round-boosting-valuation-to-155b-/
- https://www.anchorterminal.com/tools/guardrails-ai（第三方）
- https://github.com/protectai/llm-guard
- https://grepture.com/blog/llm-guard-archived-migration-guide（第三方）
- https://infosec.qa/blog/lakera-guard-vs-llm-guard-vs-nemo-guardrails（第三方）
- https://github.com/protectai/rebuff
- https://github.com/deadbits/vigil-llm
- https://github.com/meta-llama/PurpleLlama
- https://github.com/meta-llama/PurpleLlama/blob/main/Llama-Guard4/12B/MODEL_CARD.md
- https://github.com/meta-llama/PurpleLlama/blob/main/Llama-Prompt-Guard-2/86M/MODEL_CARD.md
- https://arxiv.org/abs/2505.03574（LlamaFirewall）
- https://github.com/ibm-granite/granite-guardian
- https://huggingface.co/ibm-granite/granite-guardian-4.1-8b
- https://github.com/invariantlabs-ai/invariant
- https://github.com/snyk/agent-scan
- https://raw.githubusercontent.com/snyk/agent-scan/main/CHANGELOG.md
- https://snyk.io/news/snyk-acquires-invariant-labs-to-accelerate-agentic-ai-security-innovation/
- https://labs.snyk.io/resources/snyk-labs-invariant-labs/
- https://siliconangle.com/2025/06/24/snyk-acquires-invariant-labs-expand-ai-agent-security-capabilities/
- https://github.com/openai/openai-guardrails-python
- https://github.com/openai/openai-guardrails-js
- https://openai.github.io/openai-guardrails-python/
- https://openai.github.io/openai-guardrails-python/ref/checks/prompt_injection_detection/
- https://openai.com/index/introducing-gpt-oss-safeguard/
- https://openai.com/index/gpt-oss-safeguard-technical-report
- https://github.com/openai/gpt-oss-safeguard
- https://arxiv.org/abs/2407.21772（ShieldGemma）
- https://arxiv.org/abs/2504.01081（ShieldGemma 2）
- https://github.com/QwenLM/Qwen3Guard
- https://arxiv.org/abs/2510.14276（Qwen3Guard）
- https://arxiv.org/abs/2410.22770（PIGuard／NotInject）
- https://github.com/leolee99/PIGuard
- https://huggingface.co/protectai/deberta-v3-base-prompt-injection-v2
- https://arxiv.org/abs/2506.05446（Qualifire Sentinel）
- https://arxiv.org/abs/2507.15219（PromptArmor）
- https://arxiv.org/abs/2504.11358（DataSentinel）
- https://huggingface.co/nvidia/NemoGuard-JailbreakDetect
- https://huggingface.co/nvidia/Llama-3.1-Nemotron-Safety-Guard-8B-v3
- https://huggingface.co/nvidia/Nemotron-3.5-Content-Safety
- https://huggingface.co/allenai/wildguard
- https://huggingface.co/katanemo/Arch-Guard
- https://github.com/katanemo/plano

**Langfuse**
- https://langfuse.com/docs/observability/features/observation-types
- https://langfuse.com/docs/security-and-guardrails
- https://js.reference.langfuse.com/functions/_langfuse_tracing.startObservation.html

**雲端服務**
- https://learn.microsoft.com/en-us/azure/ai-services/content-safety/overview
- https://learn.microsoft.com/en-us/azure/ai-services/content-safety/whats-new
- https://learn.microsoft.com/en-us/azure/ai-services/content-safety/concepts/jailbreak-detection
- https://learn.microsoft.com/en-us/azure/foundry/guardrails/guardrails-overview
- https://learn.microsoft.com/en-us/azure/foundry/guardrails/intervention-points
- https://azure.microsoft.com/en-us/pricing/details/cognitive-services/content-safety/
- https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-tiers.html
- https://docs.aws.amazon.com/bedrock/latest/userguide/guardrails-use-invoke-guardrail-checks.html
- https://docs.aws.amazon.com/bedrock/latest/userguide/monitoring-guardrails-cw-metrics.html
- https://aws.amazon.com/bedrock/pricing/
- https://aws.amazon.com/blogs/machine-learning/tailor-responsible-ai-with-new-safeguard-tiers-in-amazon-bedrock-guardrails/
- https://docs.cloud.google.com/model-armor/overview
- https://docs.cloud.google.com/model-armor/release-notes
- https://docs.cloud.google.com/model-armor/integrations
- https://docs.cloud.google.com/model-armor/configure-logging
- https://docs.cloud.google.com/model-armor/configure-floor-settings
- https://cloud.google.com/security/products/model-armor
- https://developers.cloudflare.com/waf/detections/ai-security-for-apps/
- https://developers.cloudflare.com/waf/detections/firewall-for-ai/fields/
- https://developers.cloudflare.com/ai-gateway/features/guardrails/
- https://blog.cloudflare.com/ai-security-for-apps-ga
- https://blog.cloudflare.com/block-unsafe-llm-prompts-with-firewall-for-ai/
- https://www.mbgsec.com/_archive/2025-07-20-spikee-simple-prompt-injection-kit-for-evaluation-and-exploitation/（第三方）

**商業廠商**
- https://docs.lakera.ai/docs/api/guard
- https://docs.lakera.ai/docs/evaluation-overview
- https://www.lakera.ai/pricing
- https://www.lakera.ai/blog/lakera-guard-fall-25-adaptive-at-scale
- https://www.calcalistech.com/ctechnews/article/rj5bc1vige（Check Point 收購 Lakera）
- https://docs.litellm.ai/docs/proxy/guardrails/pillar_security
- https://www.calcalistech.com/ctechnews/article/hkjzjkjrfl（Vanta 收購 Pillar）
- https://siliconangle.com/2025/08/05/sentinelone-acquires-ai-security-startup-prompt-security
- https://www.prompt.security/
- https://noma.security/
- https://www.calcalistech.com/ctechnews/article/s19xaaudxl（Noma Series B）
- https://zenity.io/blog/coding-agent-attack-surface
- https://seedtable.com/companies/zenity/funding-rounds/series-c-2026-08（第三方）
- https://siliconangle.com/2025/09/03/cato-networks-acquires-aim-security-expand-ai-security-capabilities
- https://hiddenlayer.com/aidr/
- https://www.hiddenlayer.com/news/hiddenlayer-100m-series-b-ai-security
- https://www.prnewswire.com/news-releases/palo-alto-networks-completes-acquisition-of-protect-ai-302510757.html
- https://www.f5.com/company/news/press-releases/f5-to-acquire-calypsoai-to-bring-advanced-ai-guardrails-to-large-enterprises
- https://www.crowdstrike.com/en-us/press-releases/crowdstrike-to-acquire-pangea-to-secure-every-layer-of-enterprise-ai

**評測與設計模式**
- https://artificialanalysis.ai/articles/guardrail-safety-benchmark
- https://arxiv.org/abs/2605.28830
- https://github.com/lakeraai/pint-benchmark
- https://github.com/CheckPointSW/pint-benchmark
- https://arxiv.org/abs/2312.14197（BIPIA）
- https://github.com/microsoft/BIPIA
- https://arxiv.org/abs/2406.13352（AgentDojo）
- https://agentdojo.spylab.ai/results/
- https://github.com/ethz-spylab/agentdojo
- https://arxiv.org/abs/2403.02691（InjecAgent）
- https://arxiv.org/abs/2504.18575（WASP）
- https://arxiv.org/abs/2510.09023（The Attacker Moves Second）
- https://arxiv.org/abs/2503.18813（CaMeL）
- https://github.com/google-research/camel-prompt-injection
- https://simonwillison.net/2023/Apr/25/dual-llm-pattern/
- https://arxiv.org/abs/2506.08837（Design Patterns for Securing LLM Agents）
- https://arxiv.org/abs/2403.14720（Spotlighting）
- https://arxiv.org/abs/2502.05174（MELON）
- https://arxiv.org/abs/2412.16682（Task Shield）
- https://genai.owasp.org/llmrisk/llm062025-excessive-agency/
- https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/
- https://ai.meta.com/blog/practical-ai-agent-security/

**原始研究筆記**（scratchpad，可能被清除）：`/private/tmp/claude-501/s/305721115655/scratchpad/bt/notes-cloud.md`、`notes-vendors.md`、`notes-models.md`
