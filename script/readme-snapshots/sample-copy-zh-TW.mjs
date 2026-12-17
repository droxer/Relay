/* The sample copy the Traditional Chinese snapshots show.

   Every entry is keyed by the English the other languages keep, so one entry
   translates every place that string appears — a task title, a thread goal, a
   line of an agent's answer. Strings that are not sample copy (ids, statuses,
   commands, file paths, people's and machines' names) are left alone, so the
   Traditional Chinese screenshots still read like the real product.

   The English and Simplified Chinese snapshots keep the English sample data
   they have always shown; only zh-TW reads from this table. */

/* Agents */
const AGENT_INSTRUCTIONS = {
  "You own backend changes for the billing platform. Prefer small, reviewable diffs and always add a regression test for a bug fix.":
    "你負責計費平台的後端變更。偏好小而可審查的差異，修復缺陷時務必補上一個回歸測試。",
  "Review for correctness under concurrency, migration safety, and rollback. Block on missing tests.":
    "審查並行情況下的正確性、遷移安全性與回滾。缺少測試就擋下來。",
  "Write and run end-to-end checks. Report the exact command and its output.":
    "撰寫並執行端到端檢查，回報確切的指令與它的輸出。",
  "Break a goal into ordered, verifiable steps before anyone writes code.":
    "在任何人動手寫程式之前，把目標拆成有順序、可驗證的步驟。",
  "Repair failing builds on the shared runner. Reproduce first, then fix the root cause.":
    "修復共用執行器上失敗的建置。先重現，再修正根本原因。",
};

/* Skills */
const SKILL_COPY = {
  "Billing runbook": "計費執行手冊",
  "Review checklist": "審查檢查清單",
  "Release notes": "發行說明",
  "Incident report": "事故報告",
  "How the billing pipeline is laid out, and how to verify a change to it.":
    "計費管線的架構，以及如何驗證一項變更。",
  "The review bar for backend changes: concurrency, migrations, rollback.":
    "後端變更的審查標準：並行性、資料遷移、回滾。",
  "Turn a merged change set into customer-facing release notes.":
    "把已合併的變更整理成對外發布的發行說明。",
  "Write a blameless incident report from a timeline and a set of graphs.":
    "依時間線與一組圖表寫出不追究個人責任的事故報告。",
  "Tightened the verification steps": "收緊驗證步驟",
  "First version": "第一版",
  "Clarified edge cases": "釐清邊界情況",
};

/* Teams */
const TEAM_COPY = {
  "Platform Guild": "平台團隊",
  "Infra Response": "基礎設施應變團隊",
  "Growth Pod": "成長小組",
  "A regression test fails before the change and passes after it": "變更前失敗、變更後通過的回歸測試",
  "No migration without a rollback note": "沒有回滾說明的遷移不予採用",
  "Alert noise drops without hiding a real incident": "在不掩蓋真實事故的前提下降低告警雜訊",
  "Experiment ships behind a flag with a success metric": "實驗搭配成功指標，並以功能旗標控制發布",
  "Implements the change": "實作變更",
  "Reviews every diff before it lands": "每份差異在合併前都先審查",
  "Runs the end-to-end suite": "執行端到端測試",
  "Plans the rollout": "規劃上線時程",
  "Applies the change": "套用變更",
  "Verifies dashboards and alerts": "驗證儀表板與告警",
  "Leads the experiment": "主導實驗",
  "Drafts the plan and the metric": "草擬計畫與衡量指標",
};

/* Projects */
const PROJECT_COPY = {
  "Billing Platform": "計費平台",
  "Platform Infrastructure": "平台基礎設施",
  "Onboarding Revamp": "上手流程改版",
  "Invoice generation, exports, and the ledger reconciliation jobs.": "發票產生、匯出與帳務對帳作業。",
  "The public API edge, CI runners, and the alerting stack.": "公開 API 邊緣、CI 執行器與告警堆疊。",
  "The first-run checklist and the workspace setup flow.": "首次上手檢查清單與工作區設定流程。",
  "Owns export and invoice code paths": "負責匯出與發票的程式路徑",
  "Reviews concurrency and migrations": "審查並行性與資料遷移",
  "Keeps the end-to-end billing suite green": "維持端到端計費測試全數通過",
  "Plans rollouts and capacity": "規劃上線時程與容量",
  "Applies infrastructure changes": "套用基礎設施變更",
  "Sequences the redesign": "安排重新設計的順序",
  "Checks every step on a clean account": "在全新帳號上檢查每一個步驟",
};

/* Tasks */
const TASK_COPY = {
  "Audit webhook retry backoff": "稽核 Webhook 重試退避",
  "Draft Q4 capacity plan for shared runners": "替共用執行器擬定第四季容量計畫",
  "Document the export job runbook": "撰寫匯出作業執行手冊",
  "Redesign onboarding checklist flow": "重新設計上手檢查流程",
  "Ship the welcome-email experiment": "推出歡迎信實驗",
  "Fix billing export race condition": "修復計費匯出競態",
  "Tune infra alert thresholds": "調整基礎設施告警門檻",
  "Add per-tenant rate limiting to the public API": "為公開 API 加上每租戶速率限制",
  "Investigate dashboard chart slowdown": "調查儀表板圖表變慢",
  "Migrate CI cache to the shared runner": "將 CI 快取遷移到共用執行器",
  "Invoice PDF totals are off by one cent": "發票 PDF 合計少了一分",
  "Rotate the staging signing key": "輪替測試環境的簽章金鑰",
  "Weekly dependency audit": "每週相依套件稽核",
  "Daily error-budget report": "每日錯誤預算報告",
  "Nightly flaky-test triage": "每晚不穩定測試分流",
  "Monthly cloud cost review": "每月雲端成本檢視",
  "Weekly on-call handoff summary": "每週值班交接摘要",
  "Monthly access review": "每月存取權限檢視",
  "Daily standup digest": "每日站會摘要",
  "Friday release notes draft": "週五發行說明草稿",
  "List outdated and vulnerable packages across every service and open an issue for anything critical.":
    "列出各服務中過時或有漏洞的套件，並為任何重大項目開立議題。",
  "Summarize yesterday's SLO burn per service and flag any budget below 20%.":
    "摘要昨日各服務的 SLO 消耗，並標示任何低於 20% 的預算。",
  "Re-run last night's failures, quarantine the flaky ones, and file the real ones.":
    "重跑昨晚的失敗測試，隔離不穩定的案例，並為真正的問題開立議題。",
  "Compare spend against last month by team and call out anything that grew more than 15%.":
    "依團隊比對本月與上月的支出，並指出增幅超過 15% 的項目。",
  "Summarize open incidents, noisy alerts, and pending follow-ups for the next on-call.":
    "為下一位值班人員摘要未結案事故、雜訊告警與待辦的跟進事項。",
  "List every service account and token that has not been used in 30 days.":
    "列出 30 天內未曾使用的所有服務帳號與權杖。",
  "Collect what every agent finished, is doing, and is blocked on since yesterday.":
    "收集每位智慧體自昨日起已完成、進行中與受阻的工作。",
  "Draft customer-facing notes from everything merged this week.":
    "依本週合併的所有變更草擬對外發布的說明。",
  "Cascade is reviewing the claim path.": "Cascade 正在審查認領路徑。",
  "Scout drafted the rollout plan.": "Scout 已擬妥上線計畫。",
  "Ready for review: 4 files changed.": "可以進行審查：變更了 4 個檔案。",
  "Root cause: unbounded tooltip re-render.": "根本原因：tooltip 無上限重繪。",
  "Blocked on cache credentials.": "因快取憑證受阻。",
  "Rounding moved to the line-item level.": "四捨五入已移到單一項目層級。",
  "Both keys accepted during cutover.": "切換期間兩把金鑰都被接受。",
  "3 upgrades proposed, 0 critical.": "提出 3 項升級，0 項重大。",
  "All services within budget.": "所有服務都在預算內。",
  "2 tests quarantined.": "已隔離 2 個測試。",
  "Runner spend up 8%.": "執行器支出增加 8%。",
  "2 follow-ups carried over.": "2 項跟進事項延續。",
  "4 stale tokens flagged.": "標示 4 個過期權杖。",
  "Posted to #platform.": "已貼到 #platform。",
  "Needs production read access to the shared runner cache.": "需要共用執行器快取的正式環境讀取權限。",
  "Limits apply per tenant, not per API key": "上限按租戶計算，而不是按 API 金鑰",
  "Over-limit requests answer 429 with Retry-After": "超過上限的請求回覆 429，並附上 Retry-After",
  "Token-bucket limiter keyed by tenant, with a 429 and Retry-After past the limit.":
    "以租戶為鍵的令牌桶限流器，超過上限時回覆 429 並附上 Retry-After。",
  "tests/api/test_rate_limit.py: 12 passed": "tests/api/test_rate_limit.py: 12 通過",
};

/* Task tags */
const TAG_COPY = {
  "reliability": "可靠性",
  "api": "API",
  "planning": "規劃",
  "infra": "基礎設施",
  "docs": "文件",
  "onboarding": "上手",
  "design": "設計",
  "growth": "成長",
  "experiment": "實驗",
  "bug": "缺陷",
  "billing": "計費",
  "customer-reported": "客戶回報",
  "performance": "效能",
  "security": "資安",
  "alerts": "告警",
  "ci": "CI",
  "dependencies": "相依套件",
  "reports": "報告",
  "quality": "品質",
  "cost": "成本",
  "compliance": "合規",
};

/* Threads and the conversations inside them */
const THREAD_COPY = {
  "Two exports for the same tenant can write the same invoice batch twice. Find the race in the billing export job, fix it, and prove it with a test.":
    "同一租戶的兩次匯出可能把同一批發票寫入兩次。找出計費匯出作業中的競態，修正它，並用測試證明。",
  "I'll start by reading the export job and how it claims a batch.":
    "我先讀取匯出作業，以及它如何認領批次。",
  "Found it. `claim_batch` reads the batch row and writes `status = 'exporting'` in two separate statements, so two workers can both see `pending` before either one writes.":
    "找到了。`claim_batch` 先讀取批次列，再用另一個陳述式寫入 `status = 'exporting'`，所以兩個 worker 可能在任何一個寫入前都看到 `pending`。",
  "The race is fixed. The claim is now a single conditional update, so only one worker can win a batch:":
    "競態已修復。認領現在是一次條件式更新，所以只有一個 worker 能認領批次：",
  "| Check | Before | After |": "| 檢查 | 修正前 | 修正後 |",
  "| 50 concurrent claims on one batch | 7 duplicate exports | 0 |": "| 同一批次 50 個並行認領 | 7 份重複匯出 | 0 |",
  "| `tests/billing` | 41 passed | 44 passed |": "| `tests/billing` | 41 通過 | 44 通過 |",
  "Handing to **Cascade** for review — the change touches `job.py` and adds `test_export_race.py`.":
    "交由 **Cascade** 審查——這次改動動到 `job.py`，並新增 `test_export_race.py`。",
  "Checking that the conditional update is the only path that can move a batch out of pending.":
    "確認條件式更新是唯一能把批次移出 pending 的路徑。",
  "Reviewing the claim path. Two things so far:": "正在審查認領路徑，目前有兩點：",
  "1. The conditional update is correct, and `rowcount == 1` is the right winner check.":
    "1. 條件式更新是正確的，而 `rowcount == 1` 正是判斷勝出的方式。",
  "2. `retry_failed_batches` still sets `status = 'exporting'` without the guard — running the race test against that path next.":
    "2. `retry_failed_batches` 仍未加防護就設定 `status = 'exporting'`——接著針對那條路徑跑競態測試。",
};

export const ZH_TW_SAMPLE_COPY = {
  ...AGENT_INSTRUCTIONS,
  ...SKILL_COPY,
  ...TEAM_COPY,
  ...PROJECT_COPY,
  ...TASK_COPY,
  ...TAG_COPY,
  ...THREAD_COPY,
};
