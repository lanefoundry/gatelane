# gatelane 全功能實測彙整（2026-12-07，線上 preview，專案 e2e-check）
總計：tracing 243（201/41/1）、prompts 272（244/26/2）、eval 161（127/23/2/9 N/A）、UI 78（66/12/0）
報告：report-tracing.md / report-prompts.md / report-eval.md / report-ui.md

## P0 安全 / 資料正確性（全部已修：gatelane PR #29，2026-12-07 部署並線上重測通過）
1. 未驗證可讀：/v1/captures, datasets, replay-runs, promotions, audit-log, canaries（含 /:id）— replay-api.ts, canary-api.ts:42-75
2. 並發 ingestion 覆蓋欄位（trace output/metadata/name/user、observation model/usage/cost/endTime、startTime 變 server time）— tracing-store.ts upsertTrace/upsertObservation
3. evaluator filter.tags 為字串 → Evaluators 頁整個 app 白屏（無 error boundary）— eval-api.ts:504-510, Evaluators.tsx:175
4. 受保護 prompt 標籤可用其他標籤或 latest 刪除 — prompts-store.ts:478

## P1 功能錯誤（全部已修：5、12 由 PR #29，其餘由 PR #31，2026-12-07 部署並線上重測通過；9 的「改用專案 LLM connection」未做）
5. 成本只在首事件計算，更新 usage/model 不重算
6. 帶時區偏移的時間以原字串儲存，篩選/排序/metrics 錯
7. metrics 大範圍 + 分鐘粒度讓 Worker 503
8. metrics 無效 filter operator 未在存 dashboard/alert 時驗證，alert 永不觸發
9. evaluator 無 judge 模型時 fallback mock、錯誤訊息誤導；不用專案 LLM connection
10. score 帶 configId 需重填 dataType（應由 config 帶入）
11. annotation queue 批次加入非原子
12. 負延遲（end < start）被接受並顯示

## P2 小問題
13. ingestion/OTLP body null → 500 且整批遺失
14. 不合法 level / score source 照存
15. /v1/scores 不支援 offset
16. webhook payload projectId 固定 "gatelane"
17. model price startDate 不驗證
18. admin token 不能用 capture/canary 端點（與 README 不符）
19. score config 驗證不足；score 名稱與 config 不符仍接受
20. 狀態篩選大小寫、evaluator since 無效仍 200、dataset item 重送 409 且 id 跨專案
21. UI：共用模型價格顯示可刪、COUNT_COUNT 表頭、成本四捨五入成 $0.00、trace 404 訊息、切專案停在 404、list/detail 延遲不一致
22. 缺刪除 API（trace、score、eval dataset、queue item、evaluator）→ 臨時專案無法經 API 清除

## 缺口（README 未承諾）
- Langfuse 公開讀取 API：/api/public/traces/:id, scores, datasets, dataset-runs, score-configs, annotation-queues → SDK fetchTrace/getDataset/item.link 不能用

## App 端
- nobodyclimb ai-ask trace 無 output（= #2）
- quidproquo：LLM 呼叫記成 span（無 token/cost）；userId 是 client IP（個資）
