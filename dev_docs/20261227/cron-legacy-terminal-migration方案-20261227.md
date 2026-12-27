# 历史终态任务字段迁移修复方案

- Issue: [#948](https://github.com/cocosoft/Liri/issues/948) `[bug] 历史已完成/失败任务重新打开库后仍 enabled=true 且残留 nextRunAt`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`app/tests/tasks/cron/cronLegacyTerminalMigration.test.ts`

## 目标

旧库中已完成/失败任务的 `enabled=true` 与 `next_run_at` 残留，在 `CronJobStore.init()` 数据迁移阶段被幂等修复为 `enabled=0, next_run_at=NULL`，与 #773/#784 写入语义一致。

## 方案

### Task 1（TDD）：CRON_JOB_DATA_MIGRATIONS 增加终态 UPDATE

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Test: 新建 `app/tests/tasks/cron/cronLegacyTerminalMigration.test.ts`

**迁移 SQL（追加到 CRON_JOB_DATA_MIGRATIONS，幂等）：**
```sql
UPDATE cron_jobs
SET enabled = 0, next_run_at = NULL
WHERE state = 'completed' AND (enabled != 0 OR next_run_at IS NOT NULL);

UPDATE cron_jobs
SET enabled = 0, next_run_at = NULL
WHERE state = 'failed' AND (enabled != 0 OR next_run_at IS NOT NULL);
```
- 不改 paused / scheduled / running 数据；
- 表/列缺失兼容由现有 runDDL 幂等机制处理（先列迁移后数据迁移）。

**Steps:**
- [x] **Step 1: 写失败测试**：首次 init + upsert legacy completed/failed（enabled=true, nextRunAt 有值）→ close → 新 store 同路径 init → 断言两条 enabled=false/nextRunAt=undefined。
- [x] **Step 2: 验证失败**：当前重新打开后仍 enabled=true/nextRunAt 有值。
- [x] **Step 3: 最小实现**：追加迁移 SQL。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 旧 completed/failed 行 reopen 后 enabled=false、nextRunAt=undefined；
- 不影响 scheduled/running/paused 任务字段；
- 重复 init 幂等、无错误；
- 新写入路径 #773/#784 不回归；
- cron 全量测试通过。

## Review Focus

- UPDATE 条件包含 `(enabled != 0 OR next_run_at IS NOT NULL)` 减少无意义写入；
- 只在 CRON_JOB_DATA_MIGRATIONS 追加，不改变 DDL 顺序；
- failed 与 completed 都覆盖；SQLite `enabled != 0` 对 NULL 不匹配（enabled NOT NULL 默认 0）；
- 不修 paused 历史残留（另见 diag）。
