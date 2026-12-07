# gatelane 取代 Langfuse：工作紀錄（2026-12-06 ～ 12-07）

目標：nobodyclimb、quidproquo、daodao 共用一個 gatelane 部署取代 Langfuse。每個 app 一個「專案」，專案內用 `environment` 分正式與測試。計畫在 `docs/plans/multi-project.md`。

## 1. gatelane 本身（已合併、已部署）

| PR | 內容 |
|---|---|
| #26 | 接受 Langfuse SDK 的 `/api/public/ingestion` 與舊版單筆寫入端點（Langfuse Cloud 2026-11-16 起拒收舊 API，app 的 trace 原本都在丟） |
| #27 | 多專案 M1：專案、專案 API key（`pk-gl-…`／`sk-gl-…`）、traces／dashboards／alerts 依專案隔離，dashboard 加專案切換與 Projects 頁 |
| #28 | 多專案 M2：prompts、datasets、score configs、annotation queues、evaluators、LLM connections 改成專案範圍；模型價格分共用與專案自有（專案的優先）。migration 0017 在線上 D1 套用，之前先用線上資料匯出做過演練 |

部署後用臨時專案做過冒煙測試，之後刪除。

## 2. nobodyclimb（已接上）

- gatelane 原本的 `default` 專案改名為 nobodyclimb（id 仍是 `default`），建專屬 key。
- PR #449：preview 開 `global_fetch_strictly_public`（同帳號 Worker 呼叫 workers.dev 需要，否則 1042）。
- PR #450：production 接 gatelane，trace 標上 environment。
- PR #451：merge to prod。
- preview 與 production 的 `LANGFUSE_*` secrets 換成 gatelane 專案 key。
- 驗證：在 preview 註冊測試帳號 `gatelane-smoke@example.com` 實際提問，trace 進 nobodyclimb 專案、`environment=preview`。為了多問幾題，曾在 preview D1 重設此帳號的每日額度一次。
- **未驗證**：production 沒有流量、也沒有測試帳號，目前 0 筆 production trace。
- **當時漏看**：trace 沒有最終回答（output）。12-07 查出是 gatelane 的 bug（見第 5 節 P0-2）。
- 另外合併了 #452、#453（CI 與本機 Node 升到 26），與 gatelane 無關。

## 3. quidproquo（已接上、正式站已驗證）

- 建 gatelane 專案 `quidproquo` 與 key。
- PR #270：加 `global_fetch_strictly_public`、送 `environment`（preview／production）、trace 連結改成 gatelane 格式。
- preview secrets 換好，實測：trace＋output＋8 spans＋3 scores，`environment=preview`。
- production：12-07 你重新 `wrangler login` 後換 secrets。
  - **出錯一次**：第一次用了 zsh 不支援的 `${!var}`，三個 secret 被設成空字串（wrangler 仍回 Success），約一分鐘內發現並重設，已確認值非空。已記在 memory 避免再犯。
  - 實測：正式站送一則對話，trace（blog-rag）有 output、5 spans、3 scores，`environment=production`。

## 4. daodao（尚未動）

- 程式碼沒有接 Langfuse；AI 呼叫集中在 `daodao-ai-backend`（Python）。
- 適合接入點：`src/services/llm/logging_client.py` 的 `_write_log`（已記錄模型、token、成本、延遲）。
- 這是新功能，等你決定。

## 5. 12-07 全功能實測

起因：你指出只測了「trace 有沒有進來」。改成對線上 gatelane 每個功能實測：

- 建臨時專案 `e2e-check`＋key，測試資料只寫這裡；nobodyclimb／quidproquo 只讀與做隔離檢查。
- 4 個子代理平行測：tracing／相容 API／metrics、prompts／LLM／playground、評估、dashboard 23 頁 × 3 專案。
- 結果：754 項，638 通過；約 30 個 bug。**跨專案隔離全部通過。**

### P0（建議先修）
1. 6 條讀取路由不用登入可讀：`/v1/captures`、`datasets`、`replay-runs`、`promotions`、`audit-log`、`canaries`（目前除測試資料外皆空）。
2. 並發 ingestion 互相覆蓋：trace 的 output／metadata、generation 的模型／token／成本／結束時間遺失（nobodyclimb 沒有回答的原因）。
3. 存一筆 `filter.tags` 是字串的 evaluator，Evaluators 頁會讓整個 dashboard 白屏。
4. 受保護的 prompt 版本可透過其他標籤或 `latest` 刪除。

### P1（8 個）
成本不重算、帶時區時間篩選錯、metrics 大範圍讓 Worker 503、alert 錯誤條件可存但永不觸發、evaluator 沒設模型時錯誤訊息誤導、score 帶 configId 要重填 dataType、annotation queue 批次非原子、負延遲被接受。

### P2（約 17 個）與缺口
輸入驗證、null body 回 500、scores 無法翻頁、webhook projectId 寫死、UI 細節、多種資料缺刪除 API；Langfuse SDK 讀取類功能（`fetchTrace`、`getDataset`、dataset runs）不支援。

### App 端
- quidproquo：LLM 呼叫記成一般 span（沒有 token／成本）；`userId` 是使用者 IP（個資進 trace）。

## 6. 留在線上的測試資料

| 位置 | 內容 |
|---|---|
| gatelane `e2e-check` 專案 | 測試 traces、prompts、datasets、score configs、queues、evaluators（皆停用）。缺刪除 API，專案刪不掉，要從 D1 清 |
| gatelane nobodyclimb 專案 | 2 筆 `environment=smoke` trace、3 筆早期測試 trace |
| nobodyclimb preview | 測試帳號 `gatelane-smoke@example.com` |
| 外部 | 測試 webhook 送到 webhook.site（僅假資料） |

## 7. 尚未完成／待你決定

- 修 P0（建議一個 PR，含測試，綠燈合併部署後重測）→ 再修 P1 → P2 你挑。
- nobodyclimb production 驗證：我在正式站註冊測試帳號，或你自己問一題。
- daodao 是否接入。
- quidproquo 的 span→generation 與 userId 問題是否修。
- 清除 `e2e-check` 與上表測試資料。
- `docs/plans/multi-project.md` 進度與本檔尚未 commit。

詳細重現步驟：`docs/reports/2026-12-07-e2e/`（report-tracing／prompts／eval／ui.md，彙整在 summary.md）。
