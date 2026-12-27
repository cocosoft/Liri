# 运行中暂停任务不残留 next_run_at 方案

- Issue: [#631](https://github.com/cocosoft/Liri/issues/631) `[bug] 任务运行中被暂停后 persistRunOutcome 仍写回 next_run_at 造成 paused 残留`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronPauseDuringRun.test.ts`

## 目标

任务执行期间被用户暂停后：执行结果与计数/日志仍正常落库，但不得写回 `next_run_at`、不自动禁用改状态、不调用 `finalizeRunState` 覆盖 paused。

## 方案

### Task 1（TDD）：persistRunOutcome 识别运行中暂停

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronPauseDuringRun.test.ts`

**行为：**
- `persistRunOutcome` 开始已 `getJob` 得到 `freshJob`；新增 `pausedDuringRun = freshJob?.state === CRON_JOB_STATE.paused`；
- 仍执行 `markJobRun`/错误计数/`incrementRepeatCompleted`；
- `pausedDuringRun` 时：
  - 成功：跳过 `computeNextRun`/`updateNextRun`；
  - 失败：仍更新错误计数，但跳过自动禁用与下次运行/退避写入；
  - 末尾跳过 `finalizeRunState`（状态保持 paused，无 CAS 未命中日志）；
  - `nextRunAt` 返回 null。
- 正常（freshJob state 非 paused，包括测试假 store 返回 scheduled）路径行为不变。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store 创建任务，`executeJob` 内调用 `CronService.pause`；`scheduler.runJob(job)` 后断言 `state='paused'`、`nextRunAt=undefined`、`lastStatus='ok'`。
- [x] **Step 2: 验证失败**：当前 paused 但 nextRunAt 被写回。
- [x] **Step 3: 最小实现**：pausedDuringRun 分支跳过调度写入/finalize。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 运行中暂停后 nextRunAt 保持空、state paused、执行结果/计数仍落库；
- 正常执行、失败退避、自动禁用、恢复路径不回归；
- 没有 finalizeRunState 未命中告警（paused 场景）；
- cron 全量测试通过。

## Review Focus

- pausedDuringRun 仅判断 freshJob.state === paused（不把测试 fake 的 scheduled 当 paused）；
- 失败路径仍更新 consecutiveErrors/incrementRepeatCompleted；
- paused 场景失败不触发自动禁用 disableJob；
- 执行成功时 lastStatus/lastRunAt 仍记录；
- autoDisabled 逻辑保持。
