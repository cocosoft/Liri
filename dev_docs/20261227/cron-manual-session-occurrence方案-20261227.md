# 手动执行 session 目标任务幂等时刻修复方案

- Issue: [#994](https://github.com/cocosoft/Liri/issues/994) `[bug] 手动执行 session 目标任务使用未来 nextRunAt 作幂等键，可能去重后续定时投递`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronManualSessionOccurrence.test.ts`

## 目标

手动执行（`runJobNow`）session 目标任务时，`executeJob` 看到的 `job.nextRunAt` 等于本次手动 scheduledAt（startTime），使 `cronSessionRunner` 的 occurrence/idempotencyKey/inputId 与本次手动执行时刻一致；自动执行仍使用任务原计划 `nextRunAt`。

## 方案

### Task 1（TDD）：attemptJobRun 对手动执行传执行副本

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronManualSessionOccurrence.test.ts`

**行为：**
- `attemptJobRun(job, startTime, cronLock, manualScheduledAt)`：
  - `scheduledAt` 计算保持（手动用 manualScheduledAt）；
  - 传给 `executeWithTimeout` 的作业：
    - `manualScheduledAt !== undefined` ⇒ `{ ...job, nextRunAt: new Date(manualScheduledAt).toISOString() }`；
    - 否则原 `job`；
  - onJobStart/onJobEnd 仍收到原 job（scheduledAt 参数为本次时刻）。
- `runCronSessionJob` 不变，自动取执行副本的 nextRunAt 作为 occurrenceAt。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store + session 目标任务 nextRunAt=2030；mock Date.now 固定手动时刻；`runJobNow` 的 executeJob 动态调用 `runCronSessionJob(job,{core, now:()=>manualTime})`；fake core 捕获 deliverSessionMessage 的 idempotencyKey/inputId，断言使用手动时刻而非 2030。
- [x] **Step 2: 验证失败**：当前 key 使用 2030 future nextRunAt。
- [x] **Step 3: 最小实现**：attemptJobRun 手动执行副本。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 手动执行 session 任务：idempotencyKey=`cron:<jobId>@<startTime ISO>`、inputId 使用 startTime；
- 自动执行 session 任务：仍使用 job.nextRunAt；
- onJobStart/onJobEnd scheduledAt 与手动 startTime 一致（不回归）；
- 其他执行器（lightweight/agent）不因 nextRunAt 副本异常；
- cron 全量测试通过。

## Review Focus

- 仅在 manualScheduledAt !== undefined 时克隆，避免自动执行改变；
- 副本只覆盖 nextRunAt，保留 target/prompt/agentId/executionMode 等；
- `startTime` 与 `manualScheduledAt` 在 runJobNow 中均为同一值；
- fake core 类型满足 CronSessionDeliveryCore；
- 不改 cronSessionRunner 幂等语义。
