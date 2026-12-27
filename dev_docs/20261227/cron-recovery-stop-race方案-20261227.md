# recoverInterruptedJobs 停止竞态防护方案

- Issue: [#1099](https://github.com/cocosoft/Liri/issues/1099) `[bug] stop 期间进行中的 recoverInterruptedJobs 仍恢复并改写运行中任务`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronRecoveryStopRace.test.ts`

## 目标

start 的恢复阶段进行中若 stop 被调用，不再执行任何 `atomicRecoverJob`/`updateNextRun`/`updateJobState`/emit 写入；正常启动恢复行为不变。

## 方案

### Task 1（TDD）：recover 关键 await 后检查 running

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronRecoveryStopRace.test.ts`

**行为：**
- `recoverInterruptedJobs`：
  - `const runningJobs = await this.store.findRunningJobs(...);` 后 `if (!this.running) return;`；
  - `for (const job of runningJobs)` 每项开始前 `if (!this.running) break;`（覆盖循环中 `atomicRecoverJob/updateNextRun/updateJobState` await 期间 stop）；
  - 其余恢复逻辑/CAS/日志不变。

**Steps:**
- [x] **Step 1: 写失败测试**：fake store `findRunningJobs` 受控挂起返回 stale running 作业（interval schedule）；start 期间 stop，release 后 `await start()`；断言 atomicRecoverJob/updateNextRun/updateJobState 均未被调用。
- [x] **Step 2: 验证失败**：当前 stop 后仍执行 atomicRecoverJob/updateNextRun。
- [x] **Step 3: 最小实现**：两处 running 检查。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- findRunningJobs 挂起期间 stop ⇒ 不调用 atomicRecover/updateNextRun/updateJobState；
- 循环中 await 期间 stop ⇒ 后续作业不再恢复；
- 正常启动恢复（nextRun 更新/无 nextRun 完成）不回归；
- start 后续 catchUp/timer 已有 stop 检查不回归；
- cron 全量测试通过。

## Review Focus

- findRunningJobs 返回后检查 running；
- for 循环首行 break 检查；
- 不改变 recover 内部 try/catch、CAS 未命中 continue、emit 逻辑；
- 测试 fake store 记录写入调用次数；
- 不修改 CronScheduler 其他方法。
