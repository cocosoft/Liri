# 中断恢复终态收敛方案

- Issue: [#603](https://github.com/cocosoft/Liri/issues/603) `[bug] 中断恢复 computeNextRun 为空时未收敛 completed 且残留 next_run_at`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronRecoveryTerminalState.test.ts`

## 目标

陈旧 running 作业恢复时：
- `computeNextRun` 得到未来时间 ⇒ 更新 next_run_at 并保持 scheduled；
- `computeNextRun` 返回 null（once、repeat 耗尽、无未来发生时点）⇒ 收敛 `completed` 并清空 next_run_at，不再被 catchUp/tick 误执行。

## 方案

### Task 1（TDD）：recoverInterruptedJobs 收敛 completed

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronRecoveryTerminalState.test.ts`

**行为：**
- `recoverInterruptedJobs`：
  - `nextRun` 存在：`updateNextRun(job.id, nextRun)` + `emitCalendarStateChange(job.id, 'scheduled')`（保持原行为）；
  - `nextRun` 为 null：`updateJobState(job.id, 'completed')`（清空 next_run_at）+ `emitCalendarStateChange(job.id, 'completed')`；
  - 日志记录 `nextRun`/`nextState` 供排查。

**Steps:**
- [x] **Step 1: 写失败测试**：stale running 作业（repeat 已耗尽、nextRunAt 旧值），`findRunningJobs` 返回它、`atomicRecoverJob` 成功、`listEnabledJobs` 返回空；启动调度器后断言调用 `updateJobState(id, 'completed')`、不调用 `updateNextRun`。
- [x] **Step 2: 验证失败**：当前 recovery 只 set scheduled 路径，不调用 updateJobState。
- [x] **Step 3: 最小实现**：null nextRun 收敛 completed 并 emit。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- null nextRun 恢复后调用 updateJobState(jobId,'completed')，不调用 updateNextRun；
- 有 nextRun 的恢复仍更新 next_run_at 并 emit scheduled；
- CAS 未命中跳过后续写（保持原行为）；
- 恢复异常被捕获并 handleError；
- cron 全量测试通过。

## Review Focus

- `updateJobState` 会按 scheduled→completed 合法转移清空 next_run_at；
- emit 与日志中的 nextState 一致；
- 不改变正常 running 作业的 `completed` 收尾路径；
- 多实例 CAS 失败不误更新；
- 原 `nextRun` 恢复路径回归不变。
