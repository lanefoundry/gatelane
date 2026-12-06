# 競品研究總覽

研究日期：2026-12-06。範圍涵蓋商業產品與開源專案（開源專案列 license、GitHub stars、最新 release，數據由 `gh api` 取得）。每份文件的事實都附來源 URL，查不到的標「未查證」。

| 文件 | 範圍 | 規模 |
|---|---|---|
| [01-langfuse-deep-dive.md](01-langfuse-deep-dive.md) | Langfuse 完整功能拆解（v4 資料模型、OTLP、SDK、scores、evaluators、prompt、datasets、playground、self-host、授權與定價），附 gatelane 對照矩陣 | 規格參考 |
| [02-observability-eval-landscape.md](02-observability-eval-landscape.md) | Langfuse 以外的可觀測性與 eval 平台：15 個開源、10 個商業；驗證 gatelane 差異化主張；OTel GenAI semconv 現況 | 市場 |
| [03-red-team.md](03-red-team.md) | AI red team 工具與服務（garak、PyRIT、promptfoo、DeepTeam、Inspect、AgentDojo 等，及 Mindgard、Lakera、SPLX 等）；多輪與適應性攻擊技術 | 安全 |
| [04-blue-team-guardrails.md](04-blue-team-guardrails.md) | Runtime 防護與 guardrails（NeMo、Llama Guard / Prompt Guard、LlamaFirewall、雲端 guardrail、商業廠商）；偵測模型評測；agent 防禦設計模式 | 安全 |
| [05-ai-pentest.md](05-ai-pentest.md) | AI / agent 滲透測試：方法論與標準（OWASP LLM / Agentic Top 10、MITRE ATLAS、NIST）、工具、真實案例、以執行證據判定 | 安全 |

## 跨文件的結論

1. **Langfuse 相容要以 OTLP 為準。** Langfuse v4（Cloud 自 2026-11-16）只剩 OTLP 寫入；官方 Python v5 / JS v6 SDK 送 protobuf 到 `/api/public/otel/v1/traces`。gatelane 目前接不上，需補路徑 alias 與 protobuf 解碼。（01）
2. **對齊 Langfuse 是基本盤，不是差異化。** 線上評分、標註佇列、prompt labels、playground 已是各家標配，Langfuse OSS 又幾乎全給。（01、02）
3. **差異化主張大致仍成立，但說法要收窄。** 沒有產品同時做到「凍結正式流量重播 + Δ≥X 判定 + 自動切流 / 回滾 + 簽章報告」；但 LaunchDarkly、GrowthBook 已能依 LLM 指標自動回滾，Pramana 會簽署重播紀錄。README 與 `docs/positioning.md` 的相關段落已過時。（02）
4. **gatelane 自身還撐不起主張：** 報告用 HMAC（外部無法驗證）、canary 流量比例沒有實際分流、自動回滾只有單一門檻。（02）
5. **安全判定要從「回應文字」移到「執行證據」。** LLM judge 與後端證據有 54% 不一致（garak AgentBreaker）。gatelane 目前只看回應文字，`indirect-via-tool` 實際上是直接注入；應以 tracing 的 tool observation、canary token、OOB 回呼判定。（03、05）
6. **現有 red / blue team 判定偏樂觀：** HTTP ≥ 400 一律算擋下、mock judge 下無關鍵字也算擋下；blue team 只檢查被判為擋下的回應，沒有誤擋率與延遲成本。（03、04）
7. **標準對照過時：** 攻擊庫用 2023 版 OWASP LLM 編號，`docs/threat-model.md` 的 ASI04 / 05 / 08 名稱與 OWASP Agentic Top 10 正式版（2025-12-09）不一致；`docs/attack-library.md` 宣稱已整合 garak / PyRIT / promptfoo，程式碼中沒有。（03、05）
8. **guardrail 結果進 tracing 是空白地帶。** 沒有廠商把偵測結果寫成 OTel span 或 score（NeMo 有 span 但不轉 score）。gatelane 定位為「guardrail 的驗證、回歸與觀測層」，不做 inline 攔截。（04）
9. **市場大量整併（2026）：** Langfuse → ClickHouse、Arize → Dynatrace、Galileo → Cisco、Traceloop → ServiceNow、Promptfoo → OpenAI、Lakera → Check Point、SPLX → Zscaler、Guardrails AI → Harvey；LLM Guard、Rebuff、Counterfit 封存，Humanloop 關閉。（02、03、04）

## 對計畫的影響

已反映在 [`docs/plans/langfuse-parity.md`](../../plans/langfuse-parity.md)：新增 P3.5（Langfuse SDK 相容）並排在 P4 之前、P3 evaluator 改為支援 observation-level、P7 依研究拆成 a / b / c 三段、新增 P8（gate 差異化補強）與 P9（營運面）。
