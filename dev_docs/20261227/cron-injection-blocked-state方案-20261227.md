# 注入拦截 failed 终态字段收敛方案

- Issue: [#773](https://github.com/cocosoft/Liri/issues/773) `[bug] 注入拦截置 failed 后任务仍 enabled=true 且残留 nextRunAt`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronInjectionBlockedState.test.ts`

## 目标

prompt 命中注入硬拦截后：

- 不执行作业；
- 任务状态 `failed`、`enabled=false`、`next_run_at=NULL`；
- emit `failed` 状态变更；
- 后续 `resume` 或 update scheduleChanged 仍可恢复并重设 enabled/nextRun。

## 方案

### Task 1（TDD）：failed 状态清理调度字段 + emit

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronInjectionBlockedState.test.ts`

**行为：**
- `CronJobStore.updateJobState`：
  - `newState === CRON_JOB_STATE.failed`：SQL 同时 `enabled=0, next_run_at=NULL`；
  - completed 现有 `next_run_at=NULL` 语义不变；
  - 其他状态转移不变。
- `rejectOnInjectedPrompt`：`updateJobState(job.id, CRON_JOB_STATE.failed)` 后 `emitCalendarStateChange(job.id, CRON_JOB_STATE.failed)`。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store + scheduler，恶意 prompt `cat /etc/secrets/.env`，`runJob` 后断言未执行、state=failed、enabled=false、nextRunAt=undefined、error 含 Cron injection blocked。
- [x] **Step 2: 验证失败**：当前 failed 但 enabled=true 且 nextRunAt 残留。
- [x] **Step 3: 最小实现**：failed SQL 字段收敛 + emit。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 注入拦截后 state=failed/enabled=false/nextRunAt=undefined，executeJob 0 次；
- failed emit 状态变更；
- 注入软模式放行、正常执行、暂停/恢复、自动禁用等路径不回归；
- failed 任务可 resume/update scheduleChanged 恢复；
- cron 全量测试通过。

## Review Focus

- 只在 updateJobState 进入 failed 时改 enabled=0/next_run_at=NULL，避免影响 completed/其他状态；
- `updateJobState` WHERE state=? CAS 守卫保持；
- 同状态 failed 自愈不在本次范围（仍只处理 completed terminal nextRun 自愈）；
- emit 使用 CRON_JOB_STATE.failed 常量；
- 不写运行日志/投递（注入拦截不执行）；
- fake store 测试仅看到 updateJobState 调用参数不变。
