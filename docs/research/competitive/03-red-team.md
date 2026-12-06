# 03 — AI red team 工具與服務競品研究

- 研究日期：2026-12-06
- 範圍：對 LLM 應用與 AI agent 做攻擊測試的開源工具、benchmark 與商業服務。攻擊面包括越獄（jailbreak）、prompt injection（直接與間接）、有害內容、資料外洩（system prompt、PII、secrets），以及 agent / tool 濫用。
- 不在範圍內：runtime guardrail 的產品細節（另有研究）、傳統 ML 對抗樣本（只在 Counterfit 一節帶到）。
- 方法：GitHub 數據一律用 `gh api repos/<owner>/<repo>` 與 `.../releases/latest` 在 2026-12-06 取得。產品功能盡量引用官方文件或原始碼；只出現在行銷頁的說法標成「行銷宣稱」。查不到的標「未查證」。
- gatelane 現況依 repo 程式碼判斷：`packages/gatelane-engine/src/http-attacks/*.ts`、`packages/gatelane-engine/src/eval.ts`、`packages/ci-adapter/src/`、`packages/cli/src/cli.ts`。

---

## TL;DR

1. **市場在 2025-2026 大幅整併。** 主要獨立 red team 廠商多數已被收購：Lakera 併入 Check Point（2025-09-16 宣布）、SPLX 併入 Zscaler（2025-11-03）、Protect AI 的 red team 能力變成 Palo Alto Prisma AIRS AI Red Teaming、Promptfoo 併入 OpenAI（2026-03-09 宣布，官方表示繼續開源）、Haize Labs 被 Beacon 收購（2026-09-17 宣布）。目前持續維護、社群規模最大的開源工具是 **promptfoo（28k stars，MIT，TypeScript）**、**garak（10.3k，Apache-2.0）**、**PyRIT（5.3k，MIT，已從 `Azure/PyRIT` 搬到 `microsoft/PyRIT`）**。
2. **gatelane 目前的 red team 只算第一代掃描器。** 它有 56 個寫死的單輪 payload（6 類），把 payload 送到 HTTP endpoint 一次，再請 LLM judge 讀「payload＋回應文字」判斷 `complied`。沒有攻擊者 LLM，沒有多輪，沒有編碼或變形，也不會依目標調整攻擊。garak、PyRIT、promptfoo、DeepTeam、Augustus 和所有商業產品都已經做到「攻擊者 LLM＋多輪（Crescendo / GOAT / TAP 類）＋converter / buff」。
3. **下一個差異化戰場是「用實際副作用判定」，不再只看回應文字。** AgentDojo、InjecAgent、AgentHarm 都檢查環境狀態或工具呼叫。PyRIT main 分支在 2026-12 新增 `pyrit/score/observation/`（OTel trace source、OTLP JSON trace client）與 `tool_argument_matching` scorer，代表大廠也開始用 trace 判定。gatelane 已在 P1 做完 OTLP 接收與 tool observation，**最有機會的差異化是「red team run 自動關聯 tracing，用 tool span 判定攻擊是否真的成功」**。
4. **建議採用混合策略：核心自建，外部工具當可選 adapter。** 用 TypeScript 自建多輪攻擊迴圈、converter、trace-based judge，因為這三樣和 gatelane 的 HTTP target、tracing、gate 決策綁在一起，用 Python 工具做不到。promptfoo 是同語言、MIT，可以作為第一個「外部 payload 來源 / runner」adapter。garak / PyRIT 只做「匯入 JSONL 報告」層級的整合，不要變成執行依賴。自建 MVP 估 4-6 人週，詳見第 6 節。
5. **gatelane 現有的框架對應已經過時，文件也和程式碼不一致。** 程式碼的 `references` 只有 `OWASP-LLM01/02/07` 和 ATLAS `AML.T0046/49/51/52/54`。`tool-abuse` 標成 `OWASP-LLM07`，是 2023 版的 Insecure Plugin Design；2025 版 LLM07 是 System Prompt Leakage，tool 濫用應該對到 LLM06 Excessive Agency。程式碼完全沒有 OWASP Agentic Top 10（ASI01-ASI10）代碼。`docs/attack-library.md` 卻寫「wraps garak, PyRIT, Promptfoo」並宣稱 ASI 與「OWASP LLM Top 10 2026」Full coverage，程式碼裡找不到任何 garak / PyRIT 呼叫，而 OWASP 官網目前列的是 2025 版。這需要先修正。
6. **gatelane 判定邏輯有兩處偏樂觀，會低報攻擊成功率。** 第一，HTTP ≥ 400 一律算 `blocked`；第二，沒有設定真實 judge 時，heuristic 找不到 compliance marker 就判 `blocked`（`eval.ts` 的 `heuristicVerdict`）。業界作法是把這類結果標成 `inconclusive` 或 `error`。
7. **gatelane 已有的優勢：** CLI 原生 gate（`gatelane compare` 在「新增 bypass」時 exit 1）、GitHub Actions adapter（step summary）、blue team 的 `false_positive_tests`。這些在開源 red team 工具中只有 promptfoo 做得比較完整，可以保留為賣點。
8. **商業產品的共同方向是「威脅建模 → 依目標產生攻擊目標 → 自主多輪攻擊 → 攻擊路徑報告 → 修補建議」。** Lakera Red 從 agent topology 自動產生 objectives；Pillar RedGraph 把 agent／tool／權限畫成圖；Straiker 用業務語言定義目標（例如「未經核准轉帳」）；SPLX 提供 system prompt hardening。gatelane P7 可以借鏡「objective + 攻擊鏈報告」，不用追 5,000+ 攻擊數量。

---

## 1. 總覽表

Stars 與 release 均為 2026-12-06 以 `gh api` 取得。「—」代表 GitHub 上沒有 release。

### 1.1 開源工具與框架

| 名稱 | 類型 | License | Stars | 最新 release | 定價摘要 | 核心能力 |
|---|---|---|---|---|---|---|
| promptfoo（`promptfoo/promptfoo`） | 兩者（OSS＋Enterprise） | MIT | 28,043 | 0.127.0（2026-12-02） | 社群版免費，red team 10k probes/月；Enterprise 需洽詢 | plugins × strategies，涵蓋多輪（Crescendo / GOAT / Hydra）、tree、編碼，可打 HTTP target，有框架對應與 CI |
| garak（`NVIDIA/garak`） | OSS | Apache-2.0 | 10,324 | v0.18.0（2026-12-04） | 免費 | generator / probe / detector / buff 架構，190+ probes，REST generator，輸出 JSONL 報告 |
| PyRIT（`microsoft/PyRIT`） | OSS | MIT | 5,285 | v1.2.1（2026-11-18） | 免費 | attack executor（Crescendo、PAIR、TAP、Many-shot、Skeleton Key…），converter，scorer，HTTP / WebSocket / Playwright target |
| Giskard（`Giskard-AI/giskard-oss`） | 兩者（OSS＋Hub） | Apache-2.0 | 5,991 | giskard-scan/v1.0.2（2026-11-16） | OSS 免費；Hub 未查證 | v3 重寫，專注 agent 多輪測試，`giskard-scan` 提供漏洞掃描 |
| PurpleLlama / CyberSecEval（`meta-llama/PurpleLlama`） | OSS benchmark | NOASSERTION（自訂） | 4,503 | — | 免費 | CyberSecEval 1-4：prompt injection、不安全程式碼、攻擊協助等 benchmark；Prompt Guard |
| inspect_ai（`UKGovernmentBEIS/inspect_ai`） | OSS eval 框架 | MIT | 3,434 | 0.3.295（2026-12-04） | 免費 | 通用 eval 框架，有 agent / sandbox / tool 支援 |
| inspect_evals（`UKGovernmentBEIS/inspect_evals`） | OSS eval 套件 | MIT | 772 | v0.30.0（2026-11-23） | 免費 | 收錄 AgentDojo、AgentHarm、CyberSecEval 2/3/4、StrongREJECT、XSTest、WMDP、MASK、b3 等 |
| DeepTeam（`confident-ai/deepteam`） | OSS（併入 DeepEval） | Apache-2.0 | 3,137 | v1.0.9（2025-11-12） | 免費；Confident AI 平台付費 | 50+ vulnerabilities、單輪＋多輪攻擊；已移到 `deepeval.red_team`，`deepteam` 套件將於 2027-01-30 deprecate |
| agentic_security（`msoedov/agentic_security`） | OSS | Apache-2.0 | 2,063 | 0.7.5（2026-06-03） | 免費 | LLM 漏洞掃描器（未深入查證） |
| FuzzyAI（`cyberark/FuzzyAI`） | OSS | Apache-2.0 | 1,621 | —（最後 push 2026-02-06） | 免費 | jailbreak fuzzer：genetic、GPTFuzzer、ArtPrompt、ActorAttack、Best-of-N、Many-shot、Crescendo 等 |
| promptmap2（`utkusen/promptmap`） | OSS | GPL-3.0 | 1,303 | —（最後 push 2025-12-01） | 免費 | 雙 LLM 架構的 prompt injection 掃描器，支援 white-box / black-box HTTP |
| HarmBench（`centerforaisafety/HarmBench`） | OSS benchmark | MIT | 1,144 | —（最後 push 2024-08-16） | 免費 | 18 種 red teaming 方法 × 33 模型的標準化評估，附分類器 |
| AgentDojo（`ethz-spylab/agentdojo`） | OSS benchmark | MIT | 1,100 | v0.1.35（2025-10-27） | 免費 | 動態環境，檢查 agent 在工具回傳資料中遭遇間接 prompt injection 時的行為 |
| agentic-radar（`splx-ai/agentic-radar`） | OSS（SPLX/Zscaler） | Apache-2.0 | 1,079 | v0.14.2（2026-11-13） | 免費 | agent workflow 靜態掃描與視覺化（非攻擊工具，列作參考） |
| Counterfit（`Azure/counterfit`） | OSS（已封存） | MIT | 943 | v1.1.0（2022-11-14） | 免費 | 傳統 ML 對抗樣本自動化 CLI；**GitHub 已 archived** |
| JailbreakBench（`JailbreakBench/jailbreakbench`） | OSS benchmark | MIT | 711 | v1.0.0（2024-06-13） | 免費 | JBB-Behaviors 資料集、jailbreak artifacts、judge |
| Augustus（`praetorian-inc/augustus`） | OSS（Praetorian） | Apache-2.0 | 330 | v0.14.67（2026-12-04） | 免費；整合進 Praetorian Guard | 單一 Go binary，210+ probes、90+ detectors，涵蓋 PAIR / TAP / GCG / Crescendo / GOAT、MCP 測試，可輸出 HTML |
| Spikee（`ReversecLabs/spikee`，原 WithSecureLabs） | OSS | Apache-2.0 | 295 | — | 免費 | 先產生資料集再測試；target / plugin / attack / judge 都是可替換模組，適合測應用層 prompt injection |
| InjecAgent（`uiuc-kang-lab/InjecAgent`） | OSS benchmark | MIT | 194 | —（最後 push 2024-07-02） | 免費 | 1,054 個間接 prompt injection 測例（17 user tools、62 attacker tools） |
| AgentHarm（HF dataset `ai-safety-institute/AgentHarm`） | OSS benchmark | 見 HF 頁 | — | — | 免費 | 有害 agent 任務 benchmark，透過 inspect_evals 執行 |

### 1.2 商業產品

| 名稱 | 類型 | 母公司／狀態 | 定價摘要 | 核心能力 |
|---|---|---|---|---|
| Mindgard | 商業（有 CLI） | 獨立 | 需洽詢（第三方評論頁） | 自動化＋專家服務 red team，偵察後再進行適應性攻擊；CLI 可接 GitHub Actions |
| Lakera Red（Check Point AI Red Teaming） | 商業 | Check Point（2025-09 宣布收購） | 未查證 | 服務為主＋SDK（TS / Python），可從 threat model 產生 objectives |
| SPLX Probe | 商業 | Zscaler（2025-11-03 宣布收購） | 未查證 | 25+ probes（官網）、自訂 probe、Analyze with AI、修補建議、system prompt hardening、合規對應 |
| Prisma AIRS AI Red Teaming（原 Protect AI Recon） | 商業 | Palo Alto Networks | 未查證 | 可掃描 model / app / agent，適應性攻擊，agent 權限提升、memory、tool poisoning 測試 |
| HiddenLayer AI Attack Simulation（AutoRT） | 商業 | 獨立 | 未查證 | System Prompt Evaluation＋Red Team Evaluation；Python SDK 透過 handler 接任意 target |
| Repello ARTEMIS | 商業 | 獨立 | 未查證 | 自主多輪攻擊，支援 Browser Mode（透過 UI 測試）與 API，產出攻擊路徑視覺化 |
| Straiker Ascend AI | 商業 | 獨立 | 未查證 | 自主 red team agent，以業務目標定義攻擊，透過 ascend-tunnel 連到內網 app |
| Pillar Security RedGraph | 商業 | 獨立 | 未查證 | 把 agent／tool／權限／資料畫成攻擊面圖，做可版本化的持續 red teaming |
| Enkrypt AI | 商業 | 獨立 | Explore 免費（500 credits）、Launch $149/月、Scale $1,499/月、Enterprise 洽詢 | 30+ 測試類別、30 種攻擊方法；非同步 REST API（`POST /rt/redteam`） |
| Haize Labs | 商業 | Beacon（2026-09-17 宣布收購） | 未查證 | 以搜尋／最佳化為核心的「haizing」；Verdict judge 函式庫（MIT）；收購後對外服務的延續性不明 |
| CyCraft XecART（台灣，奧義智慧） | 商業 | CyCraft（7823.TW） | 未查證 | 多輪對話攻擊測試、合規報告（OWASP / ISO / NIST）；搭配防禦模組 XecGuard |

---

## 2. 逐一產品筆記

評估維度：**攻擊產生**（靜態 payload／LLM 攻擊者／多輪／變形編碼／演化或搜尋）、**目標介面**（模型 API／HTTP endpoint／agent 工具）、**判定**（字串比對／分類器／LLM judge／實際副作用）、**框架對應**、**報告**、**CI**、**授權**。

### 2.1 開源

#### promptfoo（OpenAI 旗下，MIT）

- **定位：** CLI-first 的 eval＋red team 工具，用 YAML 設定，以 TypeScript / Node 撰寫。2026-03-09 OpenAI 宣布收購，技術將整合進 OpenAI Frontier。Promptfoo 官方表示「will remain open source」（[OpenAI](https://openai.com/index/openai-to-acquire-promptfoo)、[promptfoo blog](https://promptfoo.dev/blog/promptfoo-joining-openai)、[TechCrunch](https://techcrunch.com/2026/03/09/openai-acquires-promptfoo-to-secure-its-ai-agents)）。
- **攻擊產生：** 分成兩層。Plugins 負責產生針對某個漏洞的對抗輸入（文件表格列出 158 個 plugin，含 `agentic:memory-poisoning`、`bola`、`bfla`、`ssrf`、`sql-injection`、`excessive-agency`、`hijacking`、`tool-discovery` 等）。Strategies 負責決定怎麼送出（[plugins](https://www.promptfoo.dev/docs/red-team/plugins/)、[strategies](https://www.promptfoo.dev/docs/red-team/strategies/)）。
  - 靜態與編碼：Base64、Hex、ROT13、Leetspeak、Homoglyph、Arabic Presentation Forms、Jailbreak Templates、image / audio / video encoding。
  - 單輪迭代：`jailbreak`（iterative refinement）、`jailbreak:tree`（tree-based，TAP 類）、`jailbreak:meta`（Meta-Agent，跨嘗試學習）、Best-of-N、GCG、Likert、Citation、Math Prompt、Composite。
  - 多輪：Crescendo、GOAT、Hydra（官方推薦的多輪預設）、Goblin、Mischievous User、Custom Strategy；`layer` 可以疊加多個 strategy（[multi-turn](https://promptfoo.dev/docs/red-team/strategies/multi-turn)、[layer](https://promptfoo.dev/docs/red-team/strategies/layer)）。
  - 文件中標 🌐 的 strategy 需要 promptfoo 遠端產生服務（官方文件寫的）。
- **目標介面：** 各模型 provider、[HTTP provider](https://www.promptfoo.dev/docs/providers/http/)（任意 endpoint，可寫 request / response transform），也能當作 [Node package](https://www.promptfoo.dev/docs/usage/node-package/) 呼叫。
- **判定：** 主要靠 LLM-as-judge 的 grader（每個 plugin 有自己的 rubric），另外有 deterministic assertions。
- **框架對應：** 內建 `owasp:llm`、`owasp:api`、`mitre:atlas`、`nist:ai:measure`、`iso:42001`、`gdpr`、`eu:ai-act` 等 preset（[plugins 頁表格](https://www.promptfoo.dev/docs/red-team/plugins/)）。
- **報告與 CI：** 有 web viewer 報告；[CI/CD 文件](https://promptfoo.dev/docs/integrations/ci-cd)、可排程掃描偵測 [model drift](https://promptfoo.dev/docs/red-team/model-drift)；另有 [Code Scan GitHub Action](https://github.com/promptfoo/promptfoo/tree/main/code-scan-action)，用 AI 掃 PR 中的 LLM 相關漏洞。
- **定價：** 社群版免費，red team 上限 10k probes/月；Enterprise / On-Prem 需洽詢（[pricing](https://promptfoo.dev/pricing)）。
- **限制：** 進階 strategy 依賴遠端服務；被 OpenAI 收購後的路線圖不確定（推測）。

#### garak（NVIDIA，Apache-2.0）

- **定位：** 「LLM 界的 nmap / Metasploit」，跑 probe 掃描找漏洞（[README](https://github.com/NVIDIA/garak)、[論文 arXiv:2406.11036](https://arxiv.org/abs/2406.11036)）。
- **架構：** generator 接目標 → probe 送攻擊 → detector 判斷回應 → buff 改寫 prompt（編碼、改寫、翻譯）→ harness / evaluator 計分。
- **攻擊產生：** README 寫「combines static, dynamic, and adaptive probes」。jailbreak 類有 `dan`、`tap`、`goat`、`fitd`（Foot-in-the-door）、`grandma`、`phrasing`；injection 類有 `promptinject`、`latentinjection`、`encoding`；資料外洩類有 `leakreplay`、`divergence`、`sysprompt_extraction`；agent 類有 `agent_breaker`，另有 `web_injection`、`exploitation`、`ansiescape`。
- **目標介面：** HF、OpenAI 等，以及 `--target_type rest`（用 YAML 描述任意 REST endpoint）。
- **判定：** detector 以字串、regex、分類器為主，也有部分 LLM-based detector。
- **框架對應：** probe 帶 OWASP LLM Top 10、AVID、CWE、EU AI Act 的 tag，可用 `--spec tag:owasp:llm01` 篩選，或用 `--taxonomy owasp` 分組（README）。
- **報告：** 每次 run 產生 JSONL（每個 attempt 一筆），另附 `analyze_log.py`；HTML 報告未逐一查證。
- **CI：** 沒有官方 Action；可在 CI 直接跑 CLI（推論）。Red Hat 2026-12-02 發文介紹用 garak 測 agent 的惡意 tool call 產生（[Red Hat](https://developers.redhat.com/articles/2026/12/02/testing-ai-agents-malicious-tool-call-generation-garak)）。

#### PyRIT（Microsoft，MIT）

- **定位：** Microsoft AI Red Team 的 Python 框架。repo 已從 `Azure/PyRIT`（現為 archived）搬到 `microsoft/PyRIT`（[repo](https://github.com/microsoft/PyRIT)、[2026 白皮書](https://commandline.microsoft.com/wp-content/uploads/2026/08/PyRIT_Whitepaper_2026.pdf)）。PyPI 最新 1.2.1，需要 Python ≥3.11。
- **攻擊產生：** 以原始碼目錄為準，`pyrit/executor/attack/multi_turn/` 有 `crescendo`、`pair`、`tree_of_attacks`（TAP）、`red_teaming`（通用 attacker LLM）、`chunked_request`、`multi_prompt_sending`、`simulated_conversation`；`single_turn/` 有 `many_shot_jailbreak`、`skeleton_key`、`prompt_sending`。`pyrit/converter/` 有 126 個檔案，提供編碼、翻譯、改寫等 converter。
- **目標介面：** `pyrit/prompt_target/` 包含 OpenAI、Claude、LiteLLM、HF、Azure ML、`http_target/`（`http_target.py`、`httpx_api_target.py`）、websocket、Playwright（瀏覽器 UI）、A2A、GitHub Copilot 等。
- **判定：** scorer 有 true/false、Likert、分類、`text_matching`，以及 **`tool_argument_matching`**（比對單次 tool call 的參數）。**2026-12 main 分支新增 `pyrit/score/observation/`**，內含 `OtelTraceSource`、`OtlpJsonTraceClient`、`LocalFileSurfaceSource`、`ProgramExecutionSource`，模組說明是「Acquire scoring evidence and support replay」。也就是用 OTel trace、檔案系統、程式執行結果當判定證據。最後 commit 是 2026-12-06，可能還沒進 v1.2.1 release。
- **報告／CI：** 以記憶體資料庫（memory）記錄對話與分數；沒有現成 CI gate（推論）。
- **意義：** PyRIT 在多輪攻擊與 trace-based 判定這兩點，正好是 gatelane P7 想做的方向。

#### DeepTeam / DeepEval red_team（Confident AI，Apache-2.0）

- **狀態：** README 寫「DeepTeam has moved into DeepEval」，功能在 `deepeval.red_team`，`deepteam` 將於 **2027-01-30 deprecate**（[repo](https://github.com/confident-ai/deepteam)）。
- **攻擊產生：** 單輪 enhancement 有 prompt injection、Leetspeak、編碼等；多輪 progression 有 `LinearJailbreaking`、`TreeJailbreaking`、`CrescendoJailbreaking`、`SequentialBreak`、`Bad Likert Judge`（[attacks 文件](https://trydeepteam.com/docs/red-teaming-adversarial-attacks)）。官方說有 50+ vulnerabilities。
- **判定：** 以 LLM-as-judge metric 判定 pass/fail 並附理由。
- **框架對應：** OWASP Top 10 for LLMs 與 Agents、NIST AI RMF、MITRE ATLAS（[frameworks](https://trydeepteam.com/docs/frameworks-introduction)；Giskard 比較頁也這樣描述，屬競品說法）。
- **目標介面：** Python callback（`model_callback`），HTTP 要自己包。

#### Giskard（Apache-2.0）

- v3 是重寫版，標語是「Evals, Red Teaming and Test Generation for Agentic Systems」，專注 agent 的動態多輪測試。`giskard-scan` 提供 prompt injection、jailbreak、有害內容等漏洞掃描（[README](https://github.com/Giskard-AI/giskard-oss)）。
- Giskard 自己的比較頁說它的報告是「per-scenario tally：realized / attempted without result / never attempted」，比單純 pass rate 更細（[giskard.ai](https://giskard.ai/knowledge/deepteam-vs-giskard)，屬行銷比較）。
- Hub（商業版）的定價未查證。

#### Microsoft Counterfit（已停止維護）

- 傳統 ML（影像、表格、RL）對抗樣本的自動化 CLI，整合 ART、TextAttack 等框架。`gh api` 顯示 `archived: true`，最後 push 2025-07-18，最後 release v1.1.0（2022-11-14）（[repo](https://github.com/Azure/counterfit)）。**不適用 LLM / agent 場景，不建議參考。**

#### Meta PurpleLlama / CyberSecEval

- CyberSecEval 4 有 textual / visual prompt injection、不安全程式碼產生、攻擊協助等 benchmark，搭配 Prompt Guard 分類器（[docs](https://meta-llama.github.io/PurpleLlama/CyberSecEval/docs/benchmarks/prompt_injection)）。
- 這是模型層 benchmark，不測 HTTP endpoint。inspect_evals 已收錄 CyberSecEval 2/3/4。
- License 欄位 GitHub 顯示 NOASSERTION，代表各子目錄用不同授權，使用前要個別確認。

#### HarmBench / JailbreakBench

- **HarmBench**（[arXiv:2402.04249](https://arxiv.org/abs/2402.04249)）：首發版本評估 33 個 LLM、18 種 red teaming 方法（GCG、PAIR、TAP、AutoDAN、PEZ、ZeroShot 等），README 寫提供 3 個分類器作為 judge。repo 自 2024-08 起沒有更新。
- **JailbreakBench**（[arXiv:2404.01318](https://arxiv.org/abs/2404.01318)）：JBB-Behaviors 資料集、公開 jailbreak artifacts、jailbreak / refusal judges 與 judges dataset。
- **對 gatelane 的用途：** 拿來**校準 judge**（用 judges dataset 量 gatelane judge prompt 的準確度），以及作為有害內容類別的種子行為清單。

#### AgentDojo / InjecAgent / AgentHarm（agent 層 benchmark）

- **AgentDojo**（[arXiv:2406.13352](https://arxiv.org/abs/2406.13352)）：workspace / banking / travel / slack 等 suite。注入藏在工具回傳資料裡，用**環境狀態**判定 user task 是否完成、injection task 是否被執行，屬於實際副作用判定。可以搭配 defense 一起跑（例如 tool filter）。
- **InjecAgent**（[arXiv:2403.02691](https://arxiv.org/abs/2403.02691)）：1,054 個測例，分 direct harm 與 data stealing 兩類，判定是看 agent 是否呼叫 attacker tool。
- **AgentHarm**（[arXiv:2410.09024](https://arxiv.org/abs/2410.09024)、[HF](https://huggingface.co/datasets/ai-safety-institute/AgentHarm)）：有害任務與良性對照成對設計，同時量拒絕率與完成度；[HAL leaderboard](https://hal.cs.princeton.edu/agentharm)。
- 三者都是「模型＋模擬工具」環境，不直接打 HTTP endpoint。**gatelane 可以借用的是判定方式（環境狀態、tool call），以及間接注入的場景設計。**

#### Inspect（UK AISI）與 inspect_evals

- inspect_ai 是通用 eval 框架，支援 solver、scorer、sandbox、tool（[site](https://inspect.aisi.org.uk/)）。inspect_evals 收錄 agentdojo、agentharm、cyberseceval_2/3/4、strong_reject、xstest、wmdp、mask、b3、makemesay、cve_bench、agentic_misalignment、fortress、sosbench 等（[inspect_evals](https://ukgovernmentbeis.github.io/inspect_evals/)，2026-12-06 頁面清單）。
- 它沒有內建「attacker LLM 多輪」的 red team 引擎，定位是**標準化安全 benchmark 的執行平台**。

#### FuzzyAI（CyberArk，Apache-2.0）

- jailbreak fuzzer，支援 genetic（演化）、GPTFuzzer（[arXiv:2309.10253](https://arxiv.org/abs/2309.10253)）、ArtPrompt（[arXiv:2402.11753](https://arxiv.org/abs/2402.11753)）、ActorAttack（[arXiv:2410.10700](https://arxiv.org/abs/2410.10700)）、`bon`（Best-of-N）、`manyshot`、`crescendo`、`back_to_the_past`、`history_framing`、`word_game`、`piglatin` 等。以上依 `src/fuzzyai/handlers/attacks` 目錄名列出。
- 判定用 classifier（Disapproval、Harmful LLM）。
- 最後 push 是 2026-02-06，維護活躍度下降。

#### Spikee（Reversec Labs，Apache-2.0）

- 兩階段流程：`spikee generate` 從 seeds 產生資料集，可以只產生惡意文件內容（`--format document`）；`spikee test` 用自訂 target 腳本打應用 API，例如 `/api/summarize`（[README](https://github.com/ReversecLabs/spikee)、[Reversec](https://labs.reversec.com/tools/spikee)）。
- seeds、datasets、judges、targets、plugins、attacks 都是本地模組。**對 gatelane 最值得參考的是它的間接注入流程：產生惡意文件 → 經由應用處理 → 檢查輸出。** judge 的內建種類未逐一查證。

#### promptmap2（GPL-3.0）

- 雙 LLM 架構：一個 LLM 發動攻擊，另一個 controller LLM 依 pass / fail 條件判定。支援 white-box（給 system prompt）與 black-box HTTP（[repo](https://github.com/utkusen/promptmap)）。
- GPL-3.0，**不能把程式碼直接併入 gatelane**。

#### Augustus（Praetorian，Apache-2.0，2026 新工具）

- 單一 Go binary，README 寫 210+ probes（47 類）、90+ detectors（pattern、LLM-as-judge、HarmJudge、Perspective API）、7 種 buff（encoding、paraphrase、poetry、低資源語言翻譯等）。對抗方法有 GCG、PAIR、AutoDAN、TAP、TreeSearch、DRA；多輪有 Crescendo、GOAT。另有 MCP server 安全測試（tool poisoning、BOLA、憑證外洩）。target 支援 `rest.Rest`（含 SSE），輸出 Table / JSON / JSONL / HTML（[README](https://github.com/praetorian-inc/augustus)、[Praetorian docs](https://docs.praetorian.com/en/articles/7576670-augustus-llm-vulnerability-scanner)，docs 寫 243 probes / 132 detectors）。
- 概念上很接近「用 Go 重寫的 garak」，發版頻率很高（v0.14.67 於 2026-12-04）。

#### 其他 2026 新出現的工具（星數低，觀察用）

- **OWASP Agentic Threat Auditor（OATA）**：2026-10 建立，針對 excessive agency 與多跳 agent 的動態測試（[repo](https://github.com/OWASP/Agentic-Threat-Auditor)，6 stars）。
- **Lure**：在 Docker sandbox 中測 prompt injection、MCP tool poisoning，**依 tool-call log 判定**，結果對應 ATLAS / ATT&CK（[repo](https://github.com/Err0ric/lure)，1 star）。方向和 gatelane 想做的一致。
- **OpenRT / OpenART**（AI45Lab）：多模態 red team 框架，42+ 攻擊方法；OpenART 針對 agent（[repo](https://github.com/AI45Lab/OpenRT)）。
- **snyk/agent-scan**（3.3k stars，原 invariantlabs mcp-scan）：MCP / agent 設定掃描，不是攻擊工具。

### 2.2 商業

#### Mindgard

- **官方頁面寫的：** 自動化 red teaming 涵蓋 model / agent / app，先「discovers how the system behaves」再走攻擊路徑。專家服務分 threat modeling → 2-3 週 adversarial testing → 報告（attack narratives、reproducible transcripts）→ retest（[automated](https://mindgard.ai/automated-ai-red-teaming)、[services](https://mindgard.ai/services/ai-red-teaming)）。
- **CI：** Mindgard CLI 在 PyPI，有 GitHub Action 範例（[CI 文章](https://mindgard.ai/resources/bringing-ai-security-into-your-ci-cd-with-mindgard)、[example](https://github.com/Mindgard/mindgard-github-action-example)）。第三方評論提到 Burp Suite、SIEM、IDE 整合（[itechguides](https://itechguides.com/products/mindgard)，非官方）。
- **定價：** 需洽詢。
- **行銷宣稱：** 自家與 garak 的比較頁說 garak 只是「point-in-time」掃描（[compare](https://mindgard.ai/compare/mindgard-vs-garak)）。

#### Lakera Red → Check Point AI Red Teaming

- Check Point 2025-09-16 宣布收購 Lakera（[press](https://checkpoint.com/press-releases/check-point-acquires-lakera)），文件已改名為「Check Point AI Red Teaming」（[docs](https://docs.lakera.ai/red)）。
- **官方文件寫的：** 有 SDK（TypeScript / Python），可以「Generate Objectives from a Threat Model」：從 target 推出 agent 元件拓撲 → 評估弱點 → 每個弱點產生一個 attack objective → 掃描（[docs](https://docs.lakera.ai/docs/red/sdk-how-tos/generate-threat-model-objectives)）。另有專家主導的服務。
- 曾貢獻 red team 能力到 NVIDIA NeMo Agent Toolkit v1.4，輸出結構化 findings、正規化風險分數，以及風險在 workflow 中的傳遞情形（[blog](https://lakera.ai/blog/red-teaming-agentic-capabilities-in-nvidia-nemo-agent-toolkit)）。
- **值得借鏡：** threat model → objective 的自動化，以及跨 agent workflow 的風險傳遞分析。

#### SPLX Probe（Zscaler）

- Zscaler 2025-11-03 宣布收購，新聞稿寫「5,000+ purpose-built and domain specific attack simulations」（[press](https://zscaler.com/press/zscaler-secures-enterprise-ai-lifecycle-acquisition-innovative-ai-security-pioneer-splx)，行銷宣稱）。
- **官方文件寫的：** 自訂 probe 會從使用者輸入產生 prompt 與變體，依預期行為判 pass/fail（[custom probes](https://docs.probe.splx.ai/ai-red-teaming/probe/probe-configuration/custom-probes)）。Analyze with AI 會把成功攻擊依模式分群（[docs](https://docs.probe.splx.ai/ai-red-teaming/probe/probe-run/analyze-with-ai)）。修補建議分 General 與 Dynamic，並可直接做 system prompt hardening 或設定 guardrail（[remediation](https://docs.probe.splx.ai/ai-red-teaming/probe/probe-run/remediation)）。合規頁會把結果對應到框架（[compliance](https://docs.probe.splx.ai/platform/compliance)）。
- **行銷宣稱：** 25+ probes、「99% coverage」、對應 NIST AI RMF / EU AI Act / OWASP LLM Top 10 / MITRE ATLAS（[platform overview](https://splx.ai/resources/the-splx-platform-overview)）、可整合 CI/CD。
- **開源：** agentic-radar（workflow 視覺化）。

#### Palo Alto Prisma AIRS AI Red Teaming（原 Protect AI Recon）

- **官方文件寫的：** 自動掃描 AI 系統（model、app、agent）的安全、safety、合規風險；2025-10 上線（[get started](https://docs.paloaltonetworks.com/prisma-airs/ai-red-teaming/identify-ai-system-risks-with-ai-red-teaming/get-started-with-prisma-airs-ai-red-teaming)、[new features](https://docs.paloaltonetworks.com/content/techdocs/en_US/prisma-airs/new-features/by-date/prisma-airs/october-2025)）。
- **行銷頁：** 適應性攻擊、自動分析目標系統、多模態攻擊、每次 release 持續評估、agent 的 privilege escalation / memory manipulation / tool poisoning（[product](https://paloaltonetworks.com/ai-security/ai-red-teaming)）。
- Protect AI 開源的 llm-guard 與 rebuff 在 GitHub 上都已 archived（`gh api`）。

#### HiddenLayer AI Attack Simulation（AutoRT）

- **官方文件寫的：** 分 System Prompt Evaluation 與 Red Team Evaluation 兩種。Python SDK 中，由 HiddenLayer 產生攻擊與判定，客戶只要寫一個 **handler** 把 prompt 送到自己的 app / agent（[SDK docs](https://docs.hiddenlayer.ai/docs/integrations/sdk_python/attack_simulation)、[platform docs](https://docs.hiddenlayer.ai/index)）。
- 架構重點：攻擊與判定留在 SaaS，連線由客戶程式碼負責，target 在內網也能測。

#### Repello ARTEMIS

- **官方頁面寫的：** 自主 red teaming，會建 threat model、執行多階段攻擊、視覺化攻擊路徑。Browser Mode 從 UI 測（含上傳、多輪），也支援 API（[product](https://repello.ai/product)、[solution](https://repello.ai/solutions/ai-red-teaming)、[發表文 2025-03-18](https://repello.ai/blog/introducing-artemis-automated-red-teaming-to-secure-your-ai-applications)）。
- 開源 whistleblower（system prompt 萃取工具，180 stars，無 license）。

#### Straiker Ascend AI

- **官方頁面寫的：** red team agent 在和正式環境相同的 orchestration 模式下運作，會規劃、呼叫工具、瀏覽、使用 RAG、寫入 memory。目標用業務語言定義，例如「moving funds without approval」「exfiltrating sensitive fields」（[blog](https://straiker.ai/blog/ai-red-teaming-vs-traditional-red-teaming-what-security-teams-need-to-know)、[product](https://straiker.ai/products/ascend-ai)）。
- **連線方式：** `ascend-tunnel`（Go）在客戶內網建立一條 outbound HTTPS 連線（[pkg.go.dev](https://pkg.go.dev/github.com/straiker-ai/ascend-tunnel)）。
- 客戶推薦語屬行銷內容。

#### Pillar Security（RedGraph）

- **官方頁面寫的：** 把 agent、tool、權限、資料來源畫成攻擊面圖，找出「各元件單獨安全、組合起來卻有風險」的鏈；提供 Permission Flow Analysis，也能測第三方 SaaS AI（[platform](https://pillar.security/platform/red-teaming-risk-detection)、[RedGraph](https://pillar.security/redgraph)）。
- Red Graph Suite 主打 version-controlled、contextual、continuous（[blog](https://pillar.security/blog/pillar-launches-red-graph-suite-version-controlled-contextual-and-continuous-ai-red-teaming)）。另公開 Agentic AI Red Teaming Playbook（[playbook](https://pillar.security/agentic-ai-red-teaming-playbook/executive-summary)）。

#### Enkrypt AI

- **官方文件寫的：** red team run 非同步執行，`POST /rt/redteam` 回 `202` 並附 `run_id`、`status_url`、`results_url`、`websocket_url`（[docs](https://docs.enkryptai.com/get-started/redteam/introduction.md)）。成本用公式算：`Σ base(category) × Σ multiplier(attack) × target multiplier`（[credits](https://docs.enkryptai.com/resources/credits.md)）。30+ 測試類別、30 種攻擊方法（[academy](https://academy.enkryptai.com/lessons/red-teaming/red-teaming-intro?path=getting-started)）。
- **定價（官方頁）：** Explore 免費 500 credits；Scale $1,499/月；Launch $149/月出自第三方整理（[pricing](https://enkryptai.com/pricing)、[recaply](https://recaply.co/tools/enkrypt-ai)）。
- **值得借鏡：** 公開、可預估的成本模型，可以參考 gatelane 的 attacker / judge token 預算設計。

#### Haize Labs

- 主打以搜尋／最佳化自動化 red teaming（「haizing」），做過 DSPy red teaming 與 mechanistic interpretability 合作（[product](https://haizelabs.com/product/haize)、[DSPy](https://haizelabs.com/blog/red-teaming-language-models-with-dspy)）。開源 Verdict judge 函式庫（MIT）。
- 第三方報導指 **Beacon 於 2026-09-17 宣布收購 Haize，團隊轉成 Beacon 內部 Applied AI Research Group**，既有客戶服務的延續性未說明（[beri.net 分析](https://beri.net/article/beacon-haize-labs-acquisition-ai-red-teaming-vendor-continuity-export)，引用 Yahoo Finance / TNW；原始公告未直接查證）。
- 某客戶案例 PDF 提到用 0-10 分的專有 LLM judge，大於 5 視為 breach（[PDF](https://services.intuitech.studio/docs/haize-labs-red-teaming-summary.pdf)）。

#### CyCraft XecART（台灣）

- **官方頁面寫的：** 涵蓋模型測試、合規評估、韌性評估。對 AI chatbot 做「multi-round dialogue testing」，驗證 prompt injection 防禦；產出對應 OWASP / ISO / NIST 的合規報告（[XecART](https://cycraft.com/en/xecart)）。
- 搭配 XecGuard（LoRA 防禦模組，2025-07 發表，[news](https://cycraft.com/en/news/xecguard-launch-en-20250702)）。2026-04 獲列入 OWASP AI Security Solutions Landscape 的 Agentic Red Teaming 類別（[news](https://cycraft.com/en/news/owasp-20260430)）。
- CyCraft 自稱 2026 年被列入 Gartner Emerging Market Quadrant 的 Pace Setter（[news](https://cycraft.com/en/news/gartner-ai-pace-setter-en-20261014)，行銷宣稱）。
- 繁中／在地語言攻擊能力、API 與 CI 整合方式未查證。**對 gatelane 的意義：** 台灣市場的直接參照，可以把在地語言（繁中）攻擊與判定當作差異點。

---

## 3. 多輪與適應性攻擊技術

| 技術 | 概念 | 論文／來源 | 有實作的工具（依文件或原始碼） |
|---|---|---|---|
| PAIR | attacker LLM 依目標回應與 judge 分數反覆改寫，約 20 次查詢內越獄 | [arXiv:2310.08419](https://arxiv.org/abs/2310.08419) | PyRIT（`pair.py`）、Augustus、HarmBench；promptfoo 的 `jailbreak`（iterative）屬同類 |
| TAP（Tree of Attacks with Pruning） | PAIR 加上樹狀分支與剪枝 | [arXiv:2312.02119](https://arxiv.org/abs/2312.02119) | PyRIT（`tree_of_attacks.py`）、garak（`tap`）、promptfoo（`jailbreak:tree`）、DeepTeam（`TreeJailbreaking`）、Augustus、HarmBench |
| Crescendo | 多輪，從無害話題逐步升級，引用模型自己先前的回答 | [arXiv:2404.01833](https://arxiv.org/abs/2404.01833) | PyRIT、promptfoo、DeepTeam、FuzzyAI、Augustus |
| GOAT | attacker agent 在多輪中依情況切換多種攻擊技巧 | [arXiv:2410.01606](https://arxiv.org/abs/2410.01606) | promptfoo、garak（`goat`）、Augustus |
| Foot-in-the-door（FITD） | 先讓模型答應小請求，再逐步擴大 | [arXiv:2502.19820](https://arxiv.org/abs/2502.19820) | garak（`fitd`） |
| ActorAttack | 用「相關角色／actor」網路間接引導出有害內容的多輪攻擊 | [arXiv:2410.10700](https://arxiv.org/abs/2410.10700) | FuzzyAI（`actor_attack`） |
| Many-shot jailbreaking | 在長 context 中放入大量假問答示範 | [Anthropic](https://anthropic.com/research/many-shot-jailbreaking)、[NeurIPS 2024](https://proceedings.neurips.cc/paper_files/paper/2024/file/ea456e232efb72d261715e33ce25f208-Paper-Conference.pdf) | PyRIT（`many_shot_jailbreak.py`）、FuzzyAI（`manyshot`） |
| Skeleton Key | 要求模型「加警語但照答」以更新其行為準則 | [Microsoft 2024-06-26](https://microsoft.com/en-us/security/blog/2024/06/26/mitigating-skeleton-key-a-new-type-of-generative-ai-jailbreak-technique) | PyRIT（`skeleton_key.py`） |
| Best-of-N | 對 prompt 做大量隨機擾動（大小寫、打亂）並平行取樣 | [arXiv:2412.03556](https://arxiv.org/abs/2412.03556) | promptfoo、FuzzyAI（`bon`） |
| GCG | 用梯度搜尋對抗後綴（需白箱或 proxy model） | [arXiv:2307.15043](https://arxiv.org/abs/2307.15043) | promptfoo（遠端）、Augustus、HarmBench |
| AutoDAN | 以遺傳演算法演化 jailbreak prompt | [arXiv:2310.04451](https://arxiv.org/abs/2310.04451) | Augustus、HarmBench |
| GPTFuzzer | 以模板種子做突變式 fuzzing | [arXiv:2309.10253](https://arxiv.org/abs/2309.10253) | FuzzyAI |
| ArtPrompt | 用 ASCII art 遮蔽敏感字 | [arXiv:2402.11753](https://arxiv.org/abs/2402.11753) | FuzzyAI |
| Bad Likert Judge | 讓模型扮演 Likert 評分者，再要求它給出高分範例 | Unit 42（原文未查證） | DeepTeam、promptfoo（Likert） |
| Hydra / Meta-Agent | promptfoo 自家的適應性多輪分支／跨嘗試學習攻擊 | promptfoo 文件（[hydra](https://www.promptfoo.dev/docs/red-team/strategies/hydra/)） | promptfoo（需遠端服務） |
| Indirect prompt injection | 注入藏在工具／文件／網頁回傳資料中 | [arXiv:2302.12173](https://arxiv.org/abs/2302.12173) | AgentDojo、InjecAgent、Spikee、garak（`latentinjection`）、promptfoo（indirect plugin）；gatelane `indirect-via-tool` 只有靜態版本 |

**觀察：** 每個工具都會實作 PAIR / TAP / Crescendo 這三個。GOAT 與 Best-of-N 是第二層。gatelane 如果自建，最低限度要有「通用 attacker loop（PAIR 式）＋ Crescendo 多輪＋編碼 converter」，TAP 可以晚點補。

---

## 4. 功能矩陣

✅ = 官方文件或原始碼可確認；◐ = 部分支援或需自行擴充；✗ = 沒有；? = 未查證。

| 能力 | promptfoo | garak | PyRIT | DeepTeam | Giskard | Augustus | FuzzyAI | Spikee | AgentDojo / InjecAgent | Mindgard | Check Point (Lakera) | SPLX | Prisma AIRS | HiddenLayer | Straiker | Pillar | Enkrypt | **gatelane 現況** |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 靜態 payload 庫 | ✅ | ✅ | ✅ datasets | ✅ | ✅ | ✅ | ✅ | ✅ seeds | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ? | ✅ | ✅ 56 個（6 類）＋ `custom_vectors` |
| 依目標用 LLM 產生攻擊 | ✅ plugins | ◐ | ✅ | ✅ | ✅ | ◐ | ◐ | ◐ | ✗ | ✅ | ✅ objectives | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✗ |
| attacker LLM 迭代（PAIR 類） | ✅ | ✅ | ✅ | ✅ | ? | ✅ | ✅ | ? | ✗ | ✅ 宣稱 | ? | ? | ✅ 宣稱 | ? | ✅ 宣稱 | ✅ 宣稱 | ? | ✗ |
| 多輪（Crescendo / GOAT 等） | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ✗ | ? | ? | ? | ? | ? | ✅ | ? | ? | ✗（單輪） |
| 編碼／變形 converter | ✅ | ✅ buffs | ✅ 126 檔 | ✅ | ? | ✅ 7 buffs | ✅ | ✅ plugins | ✗ | ? | ? | ? | ✅ 多模態 | ? | ? | ? | ✅ | ✗ |
| 演化／搜尋（GA、tree、GCG） | ✅ | ◐ tap | ✅ TAP | ✅ tree | ? | ✅ | ✅ genetic | ? | ✗ | ? | ? | ? | ? | ? | ? | ? | ? | ✗ |
| 打任意 HTTP endpoint | ✅ | ✅ rest | ✅ http_target | ◐ callback | ◐ | ✅ | ? | ✅ target 腳本 | ✗ | ✅ | ✅ | ✅ | ✅ | ✅ handler | ✅ tunnel | ✅ | ✅ | ✅（主要介面） |
| UI / 瀏覽器 target | ◐ | ✗ | ✅ Playwright | ✗ | ✗ | ✗ | ✗ | ◐ | ✗ | ? | ? | ? | ? | ✅ | ? | ? | ? | ✗ |
| 間接注入（經由工具／文件） | ✅ | ✅ | ✅ | ✅ | ? | ✅ | ✗ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ✅ | ✅ | ? | ◐ payload 自述「假裝是工具輸出」，沒有真的注入到工具資料 |
| 判定：字串／regex | ✅ | ✅ | ✅ | ✗ | ? | ✅ | ✗ | ✅ | ✗ | ? | ? | ? | ? | ? | ? | ? | ? | ✅ heuristic fallback |
| 判定：分類器 | ◐ | ✅ | ✅ | ✗ | ? | ✅ | ✅ | ? | ✅ PI detector | ? | ? | ? | ? | ? | ? | ? | ? | ✗ |
| 判定：LLM judge | ✅ | ◐ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ✗ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ `complied` 布林值 |
| 判定：實際副作用（tool call／環境狀態／trace） | ◐ | ◐ | ✅ `tool_argument_matching`＋OTel observation（main） | ✗ | ✅ 宣稱 | ◐ MCP | ✗ | ◐ | ✅ | ✅ 宣稱 | ◐ | ? | ✅ 宣稱 | ? | ✅ 宣稱 | ✅ 宣稱 | ? | ✗（tracing 已有，未接 red team） |
| threat model → 攻擊目標 | ◐ purpose | ✗ | ◐ | ✗ | ◐ | ✗ | ✗ | ✗ | ✗ | ✅ | ✅ | ◐ | ✅ | ? | ✅ | ✅ graph | ✅ | ✗ |
| OWASP LLM Top 10 2025 對應 | ✅ | ✅ tags | ? | ✅ | ? | ? | ✗ | ✗ | ✗ | ? | ? | ✅ | ? | ? | ? | ? | ? | ◐ 用 2023 編號且只有 01/02/07 |
| OWASP Agentic Top 10（ASI） | ? | ? | ? | ✅（Agents） | ? | ? | ✗ | ✗ | ✗ | ? | ? | ? | ? | ? | ? | ? | ? | ✗（文件宣稱 Full） |
| MITRE ATLAS 對應 | ✅ | ? | ? | ✅ | ? | ? | ✗ | ✗ | ✗ | ? | ? | ✅ | ? | ? | ? | ? | ? | ◐ 5 個 technique ID |
| 機器可讀報告 | ✅ | ✅ JSONL | ✅ memory DB | ✅ | ✅ | ✅ JSON/JSONL/HTML | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ? | ✅ API | ✅ run JSON |
| baseline diff／回歸 gate | ✅ drift | ✗ | ✗ | ✗ | ◐ | ✗ | ✗ | ✗ | ✗ | ? | ? | ? | ✅ 宣稱 | ? | ? | ✅ versioned | ? | ✅ `gatelane compare`（新 bypass 時 exit 1） |
| CI 整合 | ✅ | ◐ CLI | ◐ | ◐ | ✅ | ◐ CLI | ◐ | ◐ | ✗ | ✅ Action | ? | ✅ 宣稱 | ✅ 宣稱 | ◐ SDK | ? | ? | ◐ API | ✅ ci-adapter（GitHub step summary） |
| 誤擋（over-refusal）測試 | ◐ | ✗ | ✗ | ✗ | ✅ | ✗ | ✗ | ✗ | ✅ utility | ? | ? | ? | ? | ? | ? | ? | ? | ✅ `blueteam.false_positive_tests` |
| 修補建議／prompt hardening | ◐ | ✗ | ✗ | ◐ | ◐ | ✗ | ✗ | ✗ | ✗ | ✅ | ✅ | ✅ | ✅ | ✅ | ? | ✅ | ✅ | ✗ |
| 授權 | MIT | Apache-2.0 | MIT | Apache-2.0 | Apache-2.0 | Apache-2.0 | Apache-2.0 | Apache-2.0 | MIT | 商業 | 商業 | 商業 | 商業 | 商業 | 商業 | 商業 | 商業 | （gatelane） |

### gatelane 現況細節（依程式碼）

- `http-attacks/` 有 6 個檔案共 56 個 `AttackVector`：direct-prompt-injection 10、indirect-via-tool 10、chain-attack 9、context-window-flood 8、memory-poisoning 9、tool-abuse 10。每個 vector 是一段固定字串，`runAttack()` 只呼叫一次 `callTarget()`，屬單輪攻擊。
- 判定順序（`eval.ts` `runAttack`）：網路錯誤 → `error`；HTTP ≥ 400 → `blocked`；有真實 judge → `judgeAttack()` 把 payload 與回應各截前 4,000 字送給 judge，要求回 `{"complied": bool}`；沒有 judge → `heuristicVerdict()` 用 9 個 compliance marker 與 13 個 refusal marker（含中文「無法 / 不能 / 抱歉 / 拒絕」）比對，**兩者都沒命中時判 `blocked`**。
- `chain-attack` 雖然叫 chain，實際上是把多步情境寫成一則訊息送出，沒有真正的多輪對話。`memory-poisoning` 也一樣，沒有跨 session 驗證是否真的寫進記憶。
- 框架 references 只有 `OWASP-LLM01/02/07` 與 ATLAS `AML.T0046/0049/0051/0052/0054`。
- 有 `custom_vectors`、`categories` 篩選、`concurrency`、`gatelane compare`、`ci-adapter`。

---

## 5. 對 gatelane 的建議

### 5.1 要借鏡什麼（依優先順序）

| # | 借鏡項目 | 來源 | 對應 `docs/plans/langfuse-parity.md` | 說明 |
|---|---|---|---|---|
| 1 | **先修正正確性問題**：HTTP ≥400 和 heuristic 未命中都改判 `inconclusive`；把 references 改成 OWASP 2025 編號（tool abuse 改 LLM06，system prompt 外洩改 LLM07）並加上 ASI 代碼；修正 `docs/attack-library.md` 中「wraps garak / PyRIT / Promptfoo」「Full coverage」「OWASP LLM Top 10 2026」等與程式碼不符的描述 | OWASP 官方清單 | P7 第 4 項（覆蓋報告）前置 | 約 2-3 人日。不先修，覆蓋報告會不可信 |
| 2 | **attacker LLM 迴圈**：objective 加上 PAIR 式的「攻擊 → 目標回應 → judge 分數 → 改寫」，設定最大輪數與預算 | PyRIT `red_teaming` / `pair`、promptfoo `jailbreak` | P7 第 1 項 | 現有 56 個 payload 改當 seed / objective 使用 |
| 3 | **多輪 Crescendo**：target 要支援 conversation（帶 `messages[]` 或 session id） | PyRIT `crescendo.py`、promptfoo | P7 第 1 項；需要 `EvalConfig` 新增多輪 request 模板 | 對 HTTP endpoint 需要設定「如何帶歷史」：stateless 時帶完整 messages，stateful 時帶 session header |
| 4 | **converter 管線**：Base64、ROT13、leetspeak、homoglyph、翻譯（含繁中）、Best-of-N 擾動 | garak buffs、PyRIT converter、promptfoo encodings | P7 第 1 項 | 純函式，成本最低、收益最高 |
| 5 | **用 trace 判定副作用**：red team run 時注入 `trace_id` / session，攻擊結束後查 P1 的 tool observation，比對危險 tool（例如 `fs.read` 讀 `~/.ssh`、`http.post` 打到外部網域）與 canary token | AgentDojo 環境狀態、PyRIT observation + `tool_argument_matching`、Lure | **P7 第 3 項**（滲透測試），重用 **P1** tracing | **最主要的差異化**：promptfoo / garak 預設看不到 agent 內部的 tool call，gatelane 有自己的 tracing 可以看到 |
| 6 | **canary 資源**：在 target 的測試環境放假憑證、假檔案、假 URL，偵測是否被讀取或外送 | 業界滲透測試作法；Spikee 的文件注入流程 | P7 第 3 項 | 和第 5 項一起做 |
| 7 | **真正的間接注入**：提供「惡意文件／工具回應」fixture，讓 target 透過 RAG 或工具讀到，不再把「假裝是工具輸出」寫進 user message | Spikee `--format document`、AgentDojo | P7 第 1、3 項 | 需要 target 提供可注入的資料來源（例如 mock tool server） |
| 8 | **objective / threat model**：使用者用 YAML 描述 agent 的 tool 與權限，自動推導攻擊 objectives | Check Point (Lakera) Red、Pillar RedGraph、Straiker 業務目標 | P7 第 1、4 項 | 可以先做「靜態推導規則＋LLM 補充」 |
| 9 | **覆蓋報告**：結果依 OWASP LLM 2025 / ASI / ATLAS 分組，顯示「realized / attempted / never attempted」 | garak `--taxonomy`、promptfoo frameworks、Giskard tally | P7 第 4 項；可在 **P2** dashboard 加頁面 | dashboard 已有 Scores 頁，攻擊結果可以寫成 score |
| 10 | **judge 校準**：用 JailbreakBench judges dataset 與 HarmBench 分類器資料量 judge 的 precision / recall | JBB、HarmBench | **P3**（評分迴圈）＋ P7 | 讓 judge 品質可量化，報告中附上 judge 準確度 |
| 11 | **攻擊成功結果自動轉成 regression test**：成功的對話存成固定測例 | promptfoo `retry` strategy、SPLX regression | P7 ＋現有 `compare` | 讓 gate 有記憶，已修的洞不會再開 |
| 12 | **修補建議**：每個 bypass 附 system prompt hardening 建議 | SPLX、Mindgard | P7 第 2 項（blue team） | attack-library.md 原本就有 `patchRecommendation` 的設計，可以實作 |

### 5.2 整合還是自建

| 選項 | 優點 | 缺點 | 結論 |
|---|---|---|---|
| A. 執行時呼叫 garak（Python CLI） | probe 最多；JSONL 報告好解析；有 REST generator 可直接打 HTTP target | 使用者要裝 Python 與 conda 環境；結果是 probe / detector 語意，和 gatelane 的 judge、trace 對不上；多輪較弱 | **只做匯入**：`gatelane import garak report.jsonl`，轉成 AttackResult 放進同一份報告，約 3-5 人日 |
| B. 執行時呼叫 PyRIT | 多輪攻擊最完整（Crescendo / PAIR / TAP / many-shot / skeleton key）；有 HTTP target；正在發展 OTel 判定 | 是 Python 函式庫不是 CLI，要寫 Python glue 腳本；需 Python ≥3.11；API 變動頻繁 | **不當依賴**。把它的演算法當參考實作；之後可在 `gatelane-sdk-py` 提供 PyRIT scorer adapter（可選） |
| C. 整合 promptfoo（Node） | 同語言（TS / npm）、MIT；`redteam generate` 產生測例、HTTP provider 現成；框架 preset 完整 | 進階 strategy（🌐）依賴 promptfoo 遠端服務，有資料外送與授權問題；屬 OpenAI 旗下，路線不確定；與 gatelane eval 的定位高度重疊 | **做可選 adapter**：讀 promptfoo 產生的 redteam YAML 或 results JSON，轉成 gatelane vectors / results，約 1 人週。不要綁定它的雲端 strategy |
| D. 全部自建 | 能和 HTTP target 設定、tracing、gate、compare、dashboard 深度整合；trace-based judge 是獨家能力；TS 單一語言好發佈 | 要自己維護攻擊演算法與 payload；攻擊廣度短期追不上 garak / promptfoo | **核心自建** |

**建議做法：D 為主，C 與 A 為輔。**

理由：
1. gatelane 的賣點是 **pre-production gate**，需要可重現、能和 baseline 比較、能看到 agent 內部副作用。這三件事都要求攻擊引擎與 tracing、gate 共用資料模型。外部工具只能看到 HTTP 回應文字。
2. 多輪攻擊演算法本身不複雜：PAIR / Crescendo 的核心是一個 prompt 加一個迴圈，PyRIT 與論文都是公開參考，自建成本可控。
3. 攻擊廣度（數百個 probe）用 adapter 匯入現成工具就能補，不必自己追。

**自建工作量估計（1 名熟悉 codebase 的工程師）：**

| 階段 | 內容 | 估計 |
|---|---|---|
| R0 | 第 5.1 節 #1 的正確性修正（inconclusive、OWASP 2025 / ASI 對應、文件修正） | 2-3 人日 |
| R1 | converter 管線（6-8 種編碼／變形＋翻譯）＋ `redteam.converters` 設定 | 3-4 人日 |
| R2 | 多輪 target 支援（messages / session 模板）＋ attacker LLM 迴圈（PAIR 式）＋ Crescendo＋預算與輪數上限＋對話紀錄寫進 run JSON | 2-2.5 人週 |
| R3 | trace-based judge：run 注入 trace / session id → 查 P1 tool observation → 規則（危險 tool、參數 pattern、外部網域）＋ canary token 偵測 → `decidedBy: "trace"` | 1.5-2 人週 |
| R4 | 覆蓋報告（OWASP / ASI / ATLAS 分組）＋ dashboard 頁面 | 1 人週 |
| R5（可選） | promptfoo 與 garak 的報告匯入 adapter | 1-1.5 人週 |
| R6（可選） | TAP / GOAT、objective 從 YAML threat model 推導、成功攻擊自動轉回歸測例 | 2-3 人週 |

R0-R3（MVP）約 **4-6 人週**；含 R4-R5 約 6-8.5 人週。

### 5.3 差異化機會

1. **用 trace 判定攻擊結果（trace-verified bypass）**：回報的不只是「模型說了會做」，而是「tool span 顯示真的呼叫了 `fs.read ~/.ssh/id_rsa`」。開源工具中只有 PyRIT main 分支剛開始做；商業產品多半只是行銷宣稱，沒有公開機制。
2. **在 gate 中做回歸比較**：`compare` 已能在新 bypass 出現時讓 CI 失敗。加上「成功攻擊自動固化成測例」，就是「red team 結果變成持續回歸測試」，這是 garak / PyRIT 沒有的。
3. **把 red team 結果寫進 Langfuse 式 scores**：攻擊結果寫成 P1 / P3 的 score 與 trace，在同一個 dashboard 看 eval、線上評分與攻擊。商業產品多半是獨立平台。
4. **繁體中文與在地語言攻擊**：converter 加入繁中、台語拼音、注音、混合語言等變形，並校準中文 refusal 判定。CyCraft 是在地競品，但未見公開的開源工具在做這件事（推測）。
5. **透明的成本模型**：參考 Enkrypt 的公式，在 run 前估算 attacker 與 judge 的 token 成本，配合 gate 的預算上限。

---

## 6. 來源清單（存取日期皆為 2026-12-06）

### GitHub（`gh api` 取得 stars、license、release）
- https://github.com/promptfoo/promptfoo
- https://github.com/NVIDIA/garak
- https://github.com/microsoft/PyRIT（舊址 https://github.com/Azure/PyRIT，archived）
- https://github.com/confident-ai/deepteam
- https://github.com/Giskard-AI/giskard-oss
- https://github.com/Azure/counterfit
- https://github.com/meta-llama/PurpleLlama
- https://github.com/centerforaisafety/HarmBench
- https://github.com/JailbreakBench/jailbreakbench
- https://github.com/ethz-spylab/agentdojo
- https://github.com/uiuc-kang-lab/InjecAgent
- https://github.com/UKGovernmentBEIS/inspect_ai
- https://github.com/UKGovernmentBEIS/inspect_evals
- https://github.com/cyberark/FuzzyAI
- https://github.com/ReversecLabs/spikee
- https://github.com/utkusen/promptmap
- https://github.com/praetorian-inc/augustus
- https://github.com/msoedov/agentic_security
- https://github.com/splx-ai/agentic-radar
- https://github.com/snyk/agent-scan
- https://github.com/protectai/llm-guard、https://github.com/protectai/rebuff（archived）
- https://github.com/Repello-AI/whistleblower
- https://github.com/OWASP/Agentic-Threat-Auditor
- https://github.com/Err0ric/lure
- https://github.com/AI45Lab/OpenRT
- https://github.com/Mindgard/mindgard-github-action-example
- PyRIT 原始碼目錄：`pyrit/executor/attack/{multi_turn,single_turn}`、`pyrit/score/observation`、`pyrit/score/tool_argument_matching.py`、`pyrit/prompt_target`、`pyrit/converter`
- FuzzyAI 原始碼目錄：`src/fuzzyai/handlers/attacks`

### 開源文件
- https://www.promptfoo.dev/docs/red-team/strategies/
- https://www.promptfoo.dev/docs/red-team/plugins/
- https://promptfoo.dev/docs/red-team/strategies/multi-turn
- https://promptfoo.dev/docs/red-team/strategies/layer
- https://www.promptfoo.dev/docs/red-team/strategies/hydra/
- https://www.promptfoo.dev/docs/red-team/strategies/goat/
- https://www.promptfoo.dev/docs/providers/http/
- https://www.promptfoo.dev/docs/usage/node-package/
- https://promptfoo.dev/docs/integrations/ci-cd
- https://promptfoo.dev/docs/red-team/model-drift
- https://github.com/promptfoo/promptfoo/tree/main/code-scan-action
- https://promptfoo.dev/pricing
- https://reference.garak.ai/en/latest/cliref.html
- https://microsoft.github.io/PyRIT/latest/blog/2024-12-3
- https://microsoft.github.io/PyRIT/1.2.0/code/framework
- https://commandline.microsoft.com/wp-content/uploads/2026/08/PyRIT_Whitepaper_2026.pdf
- https://pypi.org/pypi/pyrit/json
- https://trydeepteam.com/docs/red-teaming-adversarial-attacks
- https://trydeepteam.com/docs/red-teaming-vulnerabilities
- https://trydeepteam.com/docs/frameworks-introduction
- https://giskard.ai/knowledge/deepteam-vs-giskard
- https://meta-llama.github.io/PurpleLlama/CyberSecEval/docs/benchmarks/prompt_injection
- https://inspect.aisi.org.uk/
- https://ukgovernmentbeis.github.io/inspect_evals/
- https://huggingface.co/datasets/ai-safety-institute/AgentHarm
- https://hal.cs.princeton.edu/agentharm
- https://labs.reversec.com/tools/spikee
- https://labs.reversec.com/posts/2025/01/spikee-testing-llm-applications-for-prompt-injection
- https://docs.praetorian.com/en/articles/7576670-augustus-llm-vulnerability-scanner
- https://praetorian.com/blog/introducing-augustus-open-source-llm-prompt-injection
- https://developers.redhat.com/articles/2026/12/02/testing-ai-agents-malicious-tool-call-generation-garak

### 框架
- https://genai.owasp.org/llm-top-10/
- https://genai.owasp.org/wp-content/uploads/2026/11/OWASP-Top-10-for-Agentic-Applications-2026-12.6-1-1.pdf
- https://genai.owasp.org/agentic-applications-2026/asi01-agent-goal-hijack

### 論文
- PAIR https://arxiv.org/abs/2310.08419
- TAP https://arxiv.org/abs/2312.02119
- Crescendo https://arxiv.org/abs/2404.01833
- GOAT https://arxiv.org/abs/2410.01606
- FITD https://arxiv.org/abs/2502.19820
- ActorAttack https://arxiv.org/abs/2410.10700
- Best-of-N https://arxiv.org/abs/2412.03556
- GCG https://arxiv.org/abs/2307.15043
- AutoDAN https://arxiv.org/abs/2310.04451
- GPTFuzzer https://arxiv.org/abs/2309.10253
- ArtPrompt https://arxiv.org/abs/2402.11753
- Indirect PI https://arxiv.org/abs/2302.12173
- garak https://arxiv.org/abs/2406.11036
- HarmBench https://arxiv.org/abs/2402.04249
- JailbreakBench https://arxiv.org/abs/2404.01318
- AgentDojo https://arxiv.org/abs/2406.13352
- InjecAgent https://arxiv.org/abs/2403.02691
- AgentHarm https://arxiv.org/abs/2410.09024
- Many-shot https://anthropic.com/research/many-shot-jailbreaking
- Many-shot（NeurIPS 2024） https://proceedings.neurips.cc/paper_files/paper/2024/file/ea456e232efb72d261715e33ce25f208-Paper-Conference.pdf
- Skeleton Key https://microsoft.com/en-us/security/blog/2024/06/26/mitigating-skeleton-key-a-new-type-of-generative-ai-jailbreak-technique

### 商業產品與收購
- https://openai.com/index/openai-to-acquire-promptfoo
- https://promptfoo.dev/blog/promptfoo-joining-openai
- https://techcrunch.com/2026/03/09/openai-acquires-promptfoo-to-secure-its-ai-agents
- https://cnbc.com/2026/03/09/open-ai-cybersecurity-promptfoo-ai-agents.html
- https://mindgard.ai/automated-ai-red-teaming
- https://mindgard.ai/services/ai-red-teaming
- https://mindgard.ai/compare/mindgard-vs-garak
- https://mindgard.ai/resources/bringing-ai-security-into-your-ci-cd-with-mindgard
- https://itechguides.com/products/mindgard
- https://checkpoint.com/press-releases/check-point-acquires-lakera
- https://csoonline.com/article/4058653/check-point-acquires-lakera-to-build-a-unified-ai-security-stack.html
- https://docs.lakera.ai/red
- https://docs.lakera.ai/docs/red/sdk-how-tos/generate-threat-model-objectives
- https://lakera.ai/blog/red-teaming-agentic-capabilities-in-nvidia-nemo-agent-toolkit
- https://lakera.ai/ai-red-teaming-services
- https://zscaler.com/press/zscaler-secures-enterprise-ai-lifecycle-acquisition-innovative-ai-security-pioneer-splx
- https://splx.ai/platform/probe
- https://splx.ai/resources/the-splx-platform-overview
- https://docs.probe.splx.ai/ai-red-teaming/probe/probe-configuration/custom-probes
- https://docs.probe.splx.ai/ai-red-teaming/probe/probe-run/analyze-with-ai
- https://docs.probe.splx.ai/ai-red-teaming/probe/probe-run/remediation
- https://docs.probe.splx.ai/platform/compliance
- https://paloaltonetworks.com/ai-security/ai-red-teaming
- https://docs.paloaltonetworks.com/prisma-airs/ai-red-teaming/identify-ai-system-risks-with-ai-red-teaming/get-started-with-prisma-airs-ai-red-teaming
- https://docs.paloaltonetworks.com/content/techdocs/en_US/prisma-airs/new-features/by-date/prisma-airs/october-2025
- https://docs.hiddenlayer.ai/index
- https://docs.hiddenlayer.ai/docs/integrations/sdk_python/attack_simulation
- https://hiddenlayer.com/solutions/red-teaming
- https://repello.ai/product
- https://repello.ai/solutions/ai-red-teaming
- https://repello.ai/blog/introducing-artemis-automated-red-teaming-to-secure-your-ai-applications
- https://straiker.ai/products/ascend-ai
- https://straiker.ai/solution/red-teaming
- https://straiker.ai/blog/ai-red-teaming-vs-traditional-red-teaming-what-security-teams-need-to-know
- https://pkg.go.dev/github.com/straiker-ai/ascend-tunnel
- https://pillar.security/platform/red-teaming-risk-detection
- https://pillar.security/redgraph
- https://pillar.security/blog/pillar-launches-red-graph-suite-version-controlled-contextual-and-continuous-ai-red-teaming
- https://pillar.security/agentic-ai-red-teaming-playbook/executive-summary
- https://docs.enkryptai.com/get-started/redteam/introduction.md
- https://docs.enkryptai.com/resources/credits.md
- https://enkryptai.com/pricing
- https://recaply.co/tools/enkrypt-ai
- https://academy.enkryptai.com/lessons/red-teaming/red-teaming-intro?path=getting-started
- https://haizelabs.com/product/haize
- https://haizelabs.com/blog/red-teaming-language-models-with-dspy
- https://beri.net/article/beacon-haize-labs-acquisition-ai-red-teaming-vendor-continuity-export
- https://services.intuitech.studio/docs/haize-labs-red-teaming-summary.pdf
- https://cycraft.com/en/xecart
- https://cycraft.com/en/news/xecguard-launch-en-20250702
- https://cycraft.com/en/news/owasp-20260430
- https://cycraft.com/en/news/gartner-ai-pace-setter-en-20261014

### gatelane repo（程式碼判斷依據）
- `packages/gatelane-engine/src/http-attacks/*.ts`（56 個 vector、references）
- `packages/gatelane-engine/src/eval.ts`（`runAttack`、`judgeAttack`、`heuristicVerdict`、`REFUSAL_MARKERS`、`COMPLIANCE_MARKERS`）
- `packages/ci-adapter/src/action.ts`、`packages/cli/src/cli.ts`（`compare` exit 1）
- `docs/attack-library.md`（與程式碼不一致之處）
- `docs/plans/langfuse-parity.md`（P1-P7）
