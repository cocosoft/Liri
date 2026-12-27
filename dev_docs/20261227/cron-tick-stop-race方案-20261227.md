# 进行中 tick 在 stop 后不启动作业方案

- Issue: [#710](https://github.com/cocosoft/Liri/issues/710) `[bug] 调度器 stop 时进行中的 tick 仍会启动到期作业`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronTickStopRace.test.ts`

## 目标

`tick()` 在 `await store.getDueJobs(...)` 期间若调度器被 `stop()`，返回后必须中止本轮，不启动任何到期作业；正常 tick 行为不变。

## 方案

### Task 1（TDD）：getDueJobs 返回后检查 running

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronTickStopRace.test.ts`

**行为：**
- `tick()` 在 `const dueJobs = await this.store.getDueJobs(nowIso);` 之后、任何过滤/容量计算/launch 之前：
  - `if (!this.running) return 0;`
- 保留进入 tick 时的 running 检查；finally tickSource/refresh 原有行为不变。

**Steps:**
- [x] **Step 1: 写失败测试**：fake store `getDueJobs` 等待受控 gate；启动调度器后调用 `tick()`，等待一拍后 `stop()`，release gate；断言 tick 返回 0 且 executeJob 未被调用。
- [x] **Step 2: 验证失败**：当前 tick 返回 1 并启动 executeJob。
- [x] **Step 3: 最小实现**：getDueJobs 后插入 running 检查。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- stop 后进行中的 tick 返回 0，不 launchJob/不调用 executeJob；
- 正常 running 下 tick 到期任务照常启动；
- 进入 tick 时 running=false 直接返回原行为保持；
- 不改变 tick OTel span/tickSource/refresh 收尾语义；
- cron 全量测试通过。

## Review Focus

- 检查位置在 await getDueJobs 后、freshJobs 过滤前；
- 返回 0 走 finally 正常收尾；
- stop 已清 inFlight/timer/lock，不新增副作用；
- 不影响正常 tick 返回 toRun.length；
- 不改变 runJob/launchJob 行为。
