# 跨进程锁抢占失败状态回滚方案

- Issue: [#727](https://github.com/cocosoft/Liri/issues/727) `[bug] 跨进程锁抢占失败后任务停留在 running 且不再被调度`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronLockContentionState.test.ts`

## 目标

`runJobInner` 在 `markJobRunning` 之后抢跨进程锁失败时，不能把任务留在 `running`：

- 回滚状态为 `scheduled`（CAS running→scheduled），emit scheduled；
- 仍返回 `cron/execution-pending`，不写执行结果/错误计数/重复计数/运行日志；
- 锁被占用期间不因该结果触发 `runJob` finally 的 100ms 循环 wake（手动执行结束由 #700 wake 恢复调度）。

## 方案

### Task 1（TDD）：锁失败回滚 running + 抑制 execution-pending wake

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronLockContentionState.test.ts`

**行为：**
- `runJobInner` 跨进程 `tryAcquire()` 失败分支：
  - `const restored = await this.store.finishJobRun(job.id, CRON_JOB_STATE.scheduled);`
  - 命中则 `emitCalendarStateChange(job.id, 'scheduled')`；未命中仅 warn；
  - 返回原 `cron/execution-pending` 对象。
- `runJob`：
  - finally 中清理 active/inFlight 后，仅当 `this.running && result?.code !== 'cron/execution-pending'` 时 wake。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 CronJobStore 写 scheduled 作业，外部 `createCronLock(job.id).tryAcquire()` 持锁；调度器 `runJob(job)` 返回 `cron/execution-pending`、executeJob 0 次、DB `state='scheduled'`。
- [x] **Step 2: 验证失败**：当前 DB 停留在 running。
- [x] **Step 3: 最小实现**：锁失败回滚 + 抑制 wake。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 锁失败后 job.state 回到 scheduled，且不执行、不记运行日志/错误计数；
- finishJobRun CAS 未命中只告警，不抛出；
- `cron/execution-pending` 不触发 runJob wake，避免持锁期间抖动；
- 正常执行、失败、注入拦截（failed）路径不回归；
- cron 全量测试通过。

## Review Focus

- `finishJobRun(job.id, 'scheduled')` 只把 running 收回 scheduled，不触碰 next_run_at（保持原到期时间）；
- 锁失败分支仍在 try 内提前 return，不进入 persistRunOutcome；
- emit 仅在 restored=true 时调用；
- runJob finally 变量作用域处理 runJobInner 抛错（result 未赋值仍 wake）；
- 不改变 runJobNow 的锁失败语义（其 finally 已有 #700 wake）。
