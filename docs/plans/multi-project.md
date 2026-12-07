# 多專案支援 — 分期計畫

決定（2026-12-06）：gatelane 要取代 Langfuse，nobodyclimb、quidproquo、daodao 共用一個部署。像 Langfuse 一樣，用「專案」隔離資料與 key；專案內用 `environment` 分正式與測試。

## 設計

### 資料模型
- `projects`（id、name、created_at）。migration 建立 `default` 專案，既有資料全部歸它（之後可改名為 nobodyclimb）。
- `api_keys`（id、project_id、public_key、secret_hash、secret_hint、note、created_at、last_used_at、revoked_at）
  - 格式 `pk-gl-…` / `sk-gl-…`；secret 只在建立時回傳一次，DB 只存 SHA-256。
- 專案範圍的資料表加上 `project_id TEXT NOT NULL DEFAULT 'default'`（`ALTER TABLE ADD COLUMN`，不重建表）。
- **trace / observation / score 的 id 維持全域唯一**：Langfuse SDK 與 OTel 的 id 都是隨機的，實務上不會撞號。寫入時若同一 id 已屬於別的專案，就拒絕這筆，不覆寫也不搬移。這樣不用在線上 D1 重建 traces 表。
- 以名稱為唯一鍵的資料表（prompts、datasets、score configs、evaluators、LLM connections 等）要讓「名稱 + 專案」唯一，需要重建表，放在 M2。

### 驗證與專案判定（`resolveAuth`）
| 憑證 | 專案 | 可用範圍 |
|---|---|---|
| Basic `pk:sk`（Langfuse SDK 的形式） | key 所屬專案 | 已改成專案範圍的端點 |
| Bearer `sk-gl-…` | key 所屬專案 | 同上 |
| 舊的 `GATELANE_CAPTURE_TOKEN` | `default`（向下相容，現在接著的 nobodyclimb 不用改） | 全部端點 |
| `GATELANE_ADMIN_TOKEN` | header `X-Gatelane-Project` 或 query `projectId`，未指定則用 `default` | 全部端點與專案管理 |

- 還沒改成專案範圍的端點只收 admin 或舊 capture token；專案 key 呼叫會得到 403，所以分期期間資料不會跨專案外洩。
- 專案管理 API 只收 admin token。

### Dashboard
- 上方的專案切換（存在 localStorage，每個請求帶 `X-Gatelane-Project`）。
- 環境切換（全域，Traces / Sessions / Users / 總覽都套用）。
- Projects 頁：建立專案、產生與撤銷 key（secret 只顯示一次）、顯示接入說明。

## 分期

### M1 — 基礎與 tracing 範圍 — 完成 2026-12-07，`tests/integration/worker-projects.test.ts` 6 tests，本機 dashboard 實測
- [x] migration `0016_projects.sql`：`projects`、`api_keys`；traces / observations / scores / dashboards / alert_rules 加 `project_id` 與索引
- [x] `resolveAuth` middleware，設定 `projectId`、`authKind`；`requireProject`（收專案 key）與既有 `requireToken`（不收專案 key）
- [x] 專案與 key 管理 API：`GET/POST /v1/projects`、`PATCH/DELETE /v1/projects/:id`、`GET/POST /v1/projects/:id/api-keys`、`DELETE /v1/projects/:id/api-keys/:keyId`
- [x] 寫入：ingestion、OTel、Langfuse 舊版單筆端點、scores 都寫入請求的專案；id 屬於別的專案時拒絕
- [x] 讀取：traces、trace 詳情、sessions、users、scores、metrics daily、Metrics v2 都限定專案；sessions / users 加 `environment` 篩選
- [x] dashboards、alerts 限定專案；告警評估用規則所屬的專案
- [x] 內部寫分數的地方（guardrail 自動評分、線上評分）用 trace 所屬的專案
- [x] Dashboard：專案切換、環境切換、Projects 頁
- [x] 測試：A 專案 key 讀不到、寫不進 B 專案；舊 token 仍寫入 default；admin 可切換專案
- [x] 部署並遷移線上 D1；nobodyclimb 繼續用舊 token 寫入 default（PR #27，2026-12-07 部署；遷移前 Time Travel bookmark `0000003f-00000000-00005139-b213353d9aad94a75d78289f3140687b`）

### M2 — 其餘 Langfuse 資源改成專案範圍
- [x] prompts（含 labels、tags、protected labels、automations）：重建表，名稱 + 專案唯一
- [x] eval datasets / items、score configs、annotation queues、evaluators / jobs、線上評分
- [x] LLM connections、playground
- [x] model prices：`project_id` 可為空（空值＝全域共用），專案價格優先
- [x] 這些端點開放專案 key

### M3 — 接入三個專案
- [x] `default` 改名為 nobodyclimb，換成 nobodyclimb 專屬 key（preview / production 共用，用 environment 區分）
- [ ] quidproquo、daodao 各建專案與 key，送 environment，改 secret／設定接入 gatelane
- [ ] gatelane 原生功能（captures、canary、replay、OOB、MCP fixtures）維持實例層級，只收 admin / 舊 token；之後有需要再改

## 進度紀錄
- 2026-12-06：計畫建立
- 2026-12-07：M1 程式完成；新增 `GET /v1/environments`（環境下拉選單）與 `GET /v1/whoami`。prompt metrics（`/v1/prompts/:name/metrics`）仍跨專案彙總，M2 一併處理
- 2026-12-07：M2 程式完成（migration 0017）。有子表的 eval_datasets、annotation_queues 連同子表一起重建：D1 強制外鍵，先刪有子資料的父表會累積違規、rename 不會清掉，`defer_foreign_keys` 救不了
- 2026-12-07：M2 合併（#28）並部署：0017 套用前的 D1 bookmark `00000041-00000000-00005139-47222eff1380167bac46c46c188040b7`；version `20dd9aa7`。線上 smoke（smoke-m2 專案建 key → prompt／score config 隔離、default 看不到、oob 403、有 prompt 時刪專案 409）通過並已清除
- 2026-12-07：M3 第一步：`default` 顯示名稱改為 nobodyclimb（id 不變），建 nobodyclimb key（存在 `~/.config/gatelane/preview.env` 的 `NOBODYCLIMB_GL_*`），nobodyclimb preview／production 的 `LANGFUSE_PUBLIC_KEY`／`LANGFUSE_SECRET_KEY` 換成這把 key；preview 實測 trace 進 nobodyclimb 專案、env=preview
- 2026-12-07：quidproquo：建專案 `quidproquo` 與 key（`QUIDPROQUO_GL_*`）；PR vincentxuu/quidproquo#270（global_fetch_strictly_public、environment、gatelane trace 連結）合併；preview secrets 已換，實測 trace＋8 spans＋3 scores 進 quidproquo 專案、env=preview。daodao 程式碼沒有接 Langfuse：AI 呼叫集中在 daodao-ai-backend（Python，`src/services/llm/logging_client.py` 已寫 AIQueryLog），接入要新增 tracing，另議
- 2026-12-07：quidproquo production secrets 換成 gatelane；正式站實測 trace（blog-rag，output＋5 spans＋3 scores）進 quidproquo 專案、env=production。nobodyclimb 正式站尚無 trace（只有 preview 與測試資料）
