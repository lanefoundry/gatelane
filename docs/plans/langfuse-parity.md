# Langfuse 同等能力 — 分期計畫

決定（2026-12-06）：gatelane 對齊 Langfuse 全部能力（tracing、metrics、scores、線上評分、人工標註、prompt 管理、playground），同時保留既有的 promotion gate / red team。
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

### P2 — Dashboard
- [ ] Traces 列表（篩選）、Trace 詳情（巢狀 observation 樹、input/output、scores）
- [ ] Sessions 列表 / 詳情
- [ ] Metrics 頁（cost / tokens / latency 趨勢，依 model）
- [ ] Scores 檢視與手動評分

### P3 — 評分迴圈
- [ ] Online evaluators：設定（filter + 抽樣率 + judge prompt），cron 對新 trace 跑 LLM-as-judge 寫入 scores
- [ ] Annotation queues：佇列、指派、人工評分 UI
- [ ] 從 trace / observation 加入 dataset item
- [ ] Model price table：未提供 cost 時依 tokens 推算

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
