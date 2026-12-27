# 手动执行完成唤醒调度器方案

- Issue: [#700](https://github.com/cocosoft/Liri/issues/700) `[bug] 手动执行完成释放并发槽后未 wake 调度器，暂缓到期任务延迟执行`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronManualRunWake.test.ts`

## 目标

`runJobNow` 释放并发槽后，若调度器 running，则立即 `wake()`，让因容量不足暂缓的到期任务及时被 tick 处理，与 `runJob` finally 行为一致。

## 方案

### Task 1（TDD）：runJobNow finally 补 wake

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronManualRunWake.test.ts`

**行为：**
- `runJobNow` finally：
  - `this.activeJobs--; this.inFlightJobs.delete(jobId);`
  - 新增 `if (this.running) this.wake();`
- 不影响未 running 时手动执行（首次启动前 `runJobNow` 不触发 wake）。

**Steps:**
- [x] **Step 1: 写失败测试**：启动调度器后替换 `wake` 为 spy，调用 `runJobNow(job.id)` 成功完成后断言 wake 调用次数 ≥1。
- [x] **Step 2: 验证失败**：当前 wake 调用次数 0。
- [x] **Step 3: 最小实现**：finally 补 `if (this.running) this.wake();`。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- running 调度器下手动执行结束触发 wake；
- 并发槽与 inFlight 清理时机不变（先清理再 wake）；
- 非 running 手动执行不 wake（保持条件判断）；
- runJob 原有 wake 行为不变；
- cron 全量测试通过。

## Review Focus

- wake 放在 finally 清理之后，避免 tick 立即看到 activeJobs 未释放；
- 条件判断 `this.running` 避免停止后 reschedule；
- 手动执行异常返回也执行 finally 清理+wake；
- 不改变 wake 内部实现；
- 不改变手动执行状态/nextRunAt 语义。
