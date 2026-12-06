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
- [ ] 內建價格表仍是 engine 既有的舊型號（gpt-4o、claude-3-5 等），新模型需靠自訂價格

### P4 — Prompt 管理
- [ ] `prompts` 表：name + version（不可變）+ labels（production / staging / 自訂）
- [ ] API：建立版本、移動 label、依 name+label/version 取用
- [ ] SDK `getPrompt()`（TS + Py，含快取）；observation 連結 prompt name/version
- [ ] Dashboard prompt 編輯 / 版本 diff

### P5 — Playground
- [ ] Worker LLM proxy（用既有 provider 設定）
- [ ] Dashboard playground：載入 prompt 版本或 trace 中的 generation，改參數重跑

### P6 — SDK 與文件
- [ ] TS / Py tracing SDK：`trace()` / `observe()`、OpenAI wrapper、批次送 `/v1/ingestion`
- [ ] `exportTurnsToOTel` 從 engine 匯出並接上 CLI `--otel-endpoint`
- [ ] OTLP protobuf 支援
- [ ] README 定位更新（不再寫「not an APM」）、CHANGELOG

### P7 — 安全：red team / blue team / AI 滲透測試
- [ ] Red team：多輪與適應性攻擊（攻擊者 LLM 依回應調整）、變形與編碼；評估整合 garak / PyRIT / promptfoo 或自建
- [ ] Blue team：離線驗證防禦有效（既有 on_block / no_leak / false_positive 擴充）＋線上攻擊偵測（guardrail observation 與 scores）
- [ ] 滲透測試：以實際影響判定（canary 資源、工具呼叫側錄、egress 偵測、副作用 judge），產出攻擊鏈報告；重用 tracing 的 tool observation
- [ ] 對應 OWASP LLM Top 10 / Agentic Top 10 / MITRE ATLAS 的覆蓋報告

## 競品研究

`docs/research/competitive/`：01 Langfuse 功能拆解、02 可觀測性與 eval 競品、03 red team、04 blue team 與 guardrails、05 AI 滲透測試。每份都含開源專案（license、stars、最新 release）。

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
