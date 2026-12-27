# 调度器 start/stop 竞态防护方案

- Issue: [#681](https://github.com/cocosoft/Liri/issues/681) `[bug] Scheduler.start 期间 stop 后仍启动定时器，已停止实例遗留活动定时器`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronStartStopRace.test.ts`

## 目标

`start()` 执行期间发生 `stop()` 时，后续启动步骤必须中止：不得创建 retryTimer，不得启动主定时器；`running=false` 时 `nextWakeAt` 保持未设置。

## 方案

### Task 1（TDD）：start 阶段取消检查

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronStartStopRace.test.ts`

**行为：**
- 在 `start()` 的每个异步阶段后检查 `if (!this.running) return;`：
  - `await recoverInterruptedJobs()` 后；
  - `await catchUpMissedJobs()` 后；
  - `await refreshTotalJobs()` 后；
  - deliveryQueue prune/recoverStaleProcessing 后、创建 retryTimer 前；
  - 100ms 延迟后、`this.timer.start(...)` 前。
- 不改变正常启动流程与已运行判断；stop 仍负责清 timers/inFlight/lock。
- 现有异步启动步骤内部已捕获自身错误，本次不改变其错误语义。

**Steps:**
- [x] **Step 1: 写失败测试**：`findRunningJobs` 返回受控挂起 promise；调用 `start()` 后 `stop()`，再释放挂起，`await start()`；断言 `status.running=false` 且 `status.nextWakeAt=undefined`。
- [x] **Step 2: 验证失败**：当前 start 继续启动 timer，`nextWakeAt` 为数字。
- [x] **Step 3: 最小实现**：插入 running 取消检查。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- start 期间 stop 后主定时器/retryTimer 不启动，nextWakeAt 未设置；
- 正常 start 仍完成恢复/追赶/刷新/定时器启动；
- 正常 stop 仍清理资源；
- 再次 start 仍可正常启动（running 状态未被破坏）；
- cron 全量测试通过。

## Review Focus

- 每个 await 后检查当前 running 标志，不在方法内重新置 true；
- 正常启动路径不触发提前 return；
- timer.start 前的 100ms 等待后必须检查；
- retryTimer 创建前必须检查；
- 不改变 stop() 的清理语义。
