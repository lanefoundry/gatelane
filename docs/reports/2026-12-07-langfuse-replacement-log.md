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

## 4. daodao（已接上 dev，見第 8 節）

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

## 8. 12-07 修復進度

### gatelane（PR #29，已合併、已部署，線上重測通過）

| P0 | 修法 | 線上重測 |
|---|---|---|
| 1 未驗證路由 | 10 條 GET 加 `requireToken` | 6 條路由：匿名 401、專案 key 403、admin 200 |
| 2 並發覆寫 | trace／observation 改單一 `INSERT … ON CONFLICT DO UPDATE`，SQL 內合併 metadata 與 tags；後到的 usage 會重算成本 | SDK `flushAt: 1` 3 次：output、metadata、名稱、span 結束時間都保留 |
| 3 evaluator 白屏 | 驗證 filter、舊資料寬鬆讀取；dashboard 加 ErrorBoundary | 字串 tags 回 400；舊的 3 筆讀成 `["ab"]` |
| 4 受保護標籤 | 以標籤刪除時檢查該版本所有標籤 | 用 staging、latest、version 刪都 403，admin 可刪 |

新增測試 `tests/integration/worker-e2e-fixes.test.ts`（對舊程式碼 6/7 失敗）；測試用 D1 加 `jitterMs` 讓並發請求真的交錯。順手修了兩個不穩定的既有測試。

### 更正：nobodyclimb 沒有回答的原因

第 5 節說「nobodyclimb 沒有回答 = P0-2」，只對一半。gatelane 修好後新 trace 仍沒有回答，實際原因有三個，其中兩個在 nobodyclimb：

1. gatelane 並發覆寫（PR #29 已修）。
2. nobodyclimb 目前跑 agent 模式，只有舊的 pipeline 路徑會 `trace.update({ output })`，agent 分支沒有。→ nobodyclimb PR #454：agent 分支補上回答與 `latency_ms` 等 metadata；`logGeneration` 補起訖時間。
3. judge 是回應後的背景工作，原本的 flush 在它結束前就跑了，judge 的結束時間永遠沒送出。→ nobodyclimb PR #455：最後一次 flush 等背景工作結束。

#454、#455 已合併到 develop、部署 preview。preview 實測：trace 有回答與 metadata（延遲 20.8 秒、2 輪、1 次工具呼叫），每個 generation 有延遲與成本，judge span 有結束時間。驗證時在 preview D1 重設過測試帳號每日額度兩次。

nobodyclimb 的 judge 結果只寫在 span output，沒有送成 Langfuse score，所以 gatelane 上沒有分數；這是 nobodyclimb 的設計，不是錯誤。

**尚未上正式站**：#452–#455 都在 develop，需要一個 develop → main 的「merge to prod」PR。

### gatelane P1（PR #31，已合併、已部署，線上重測通過）

8 項中 2 項已由 #29 解決（成本重算、負延遲來自並發覆寫），#31 修其餘 6 項：

| P1 | 線上重測 |
|---|---|
| 帶時區偏移的時間 | `+08:00` 存成 `02:00:00.000Z`，時間篩選找得到 |
| metrics 範圍過大讓 Worker 503 | 10 年 × 每分鐘 → 400 |
| 無效篩選延後才報錯 | 查詢與 dashboard 存檔都回 400 |
| annotation queue 批次非原子 | 有一筆不存在 → 404，queue 仍是空的 |
| 分數帶 configId 要重填 dataType | BOOLEAN config 送 1 → 201 |
| 沒設評分模型時默默用 mock | run 回 400「no judge configured」；線上沒設 judge，cron 略過 |

未做：evaluator 改用專案的 LLM connection（新功能）。

### nobodyclimb 正式站（PR #456 merge to prod，已部署）

在正式站註冊測試帳號 `gatelane-smoke@example.com` 問一題，trace `environment=production`，有回答、`latency_ms`、各步驟 span、judge 與每次模型呼叫的成本。正式站跑的是較舊的 pipeline 模式：其模型呼叫（generation）延遲顯示 0ms（外層 span 有實際時間），待修。App 的 EAS 建置失敗是既有問題（CI 沒有 `EXPO_TOKEN`），與本次無關。

### quidproquo（PR #271，已合併、正式站已驗證）

- 呼叫模型的步驟（writer、critic）改送 generation，帶模型與 token，gatelane 算出成本。planner 步驟沒有記 token，仍是 span。
- 訪客不再記 IP：`userId` 不設、`metadata.request_user` 改為 `visitor`（admin 仍是 `owner`）；以對話 thread 當 `sessionId`。限流仍用 IP。
- preview 與正式站各問一題：Writer、Critic 為 generation 並有成本（正式站約 $0.0009、$0.0012），無 IP，有 session 與回答。

### daodao（PR #371，已合併到 dev、已部署 dev）

- gatelane 新增專案 `daodao` 與 key；`daodao-ai-backend` repo secrets 設 `GATELANE_HOST`／`GATELANE_PUBLIC_KEY`／`GATELANE_SECRET_KEY`，CD 注入 `.env`。
- `LoggingLLMClient` 每次呼叫背景送 trace＋generation：context、user_id、模型、token、成本、起訖時間、成功或錯誤（只送例外型別）。
- **預設不送 prompt／回答原文**，與 AIQueryLog 只記字數一致；`GATELANE_CAPTURE_CONTENT=true` 才送。
- 驗證：本分支程式送 smoke trace 讀回正確（`environment=smoke`）；dev 容器已用新版重建。dev 的 AI 端點需登入，尚無真實 trace，待自然流量或每日 insight 排程（01:00 UTC）。
- 正式站：release PR #372（dev → main）已合併部署，容器 healthy、`/api/v1/health` 200。真實 trace 待使用者流量或每日 insight 排程產生後確認。


## 9. 12-07 ～ 12-08 後續

### daodao 改用 Cloudflare Workers AI（#373 → release #374，已上正式站）

groq 的 `llama-3.1-8b-instant` 已下架（12-06 的每日 insight 全部 404）。比照 quidproquo 改用 `@cf/meta/llama-4-scout-17b-16e-instruct`：CD 注入 `CLOUDFLARE_ACCOUNT_ID` 與 API token，`INSIGHT__LLM_BACKEND=cloudflare`。backend 不知道價格時不送 cost，由 gatelane 依模型價格推算。正式站在 admin playground 預覽一次：tokens 1357／165、成本約 $0.0005、延遲 5.5 秒，不含內容。已知：admin playground 的 Chat 模型在後台全是停用狀態。

### nobodyclimb 正式站修正

- **generation 延遲 0ms**（#457 → #458）：每個模型呼叫前記開始時間傳給 `logGeneration`。正式站重測：tool-selection 3.6 秒、rag 14.2 秒、judge 1.4 秒。重測前重設正式站測試帳號額度一次（只改該帳號）。
- **text-to-sql 408**（#459，已合併 develop，未上正式站）：「龍洞有哪些適合新手的路線？」被 regex 導到 text-to-sql，組答案的模型呼叫沒有 timeout，觸發 40 秒總時限（`ai_query_logs` 有一筆 `pipeline_timeout`）。改為組答案逾時改用格式化結果，並加步驟層級保底 timeout。regex 路由誤判未改，另議。

### gatelane P2（PR #35，已合併、已部署）

三條並行修正（tracing、eval／admin、dashboard）合併成一個 PR。migration 0018 把 dataset item id 改為專案內唯一，先用線上 D1 匯出演練（6 筆保留、無外鍵違反）再套用。正式站重測：null body 400、壞的 level 單筆 400 其餘照存、scores offset、價格日期驗證、admin token 可用 capture、無 token 401、刪除 trace 後 404、跨專案刪除 404。

### 測試資料

依指示先不清除。
