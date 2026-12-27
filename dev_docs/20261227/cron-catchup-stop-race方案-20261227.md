# catchUp 停止竞态防护方案

- Issue: [#735](https://github.com/cocosoft/Liri/issues/735) `[bug] 调度器 stop 时进行中的 catchUp 仍会启动遗漏作业`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronCatchUpStopRace.test.ts`

## 目标

`start()` 执行 `catchUpMissedJobs()` 期间若 `stop()` 被调用，catchUp 必须中止，不再启动任何遗漏作业；正常启动追赶行为不变。

## 方案

### Task 1（TDD）：catchUp 关键点检查 running

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronCatchUpStopRace.test.ts`

**行为：**
- `catchUpMissedJobs`：
  - `const enabledJobs = await this.store.listEnabledJobs();` 后立即 `if (!this.running) return;`；
  - 筛选/排序/容量计算循环（含期间 await）结束后、`for (const { job } of toRun) this.launchJob(job)` 前再次 `if (!this.running) return;`。
- 正常 running 下追赶数量/排序/指标/日志保持原样。

**Steps:**
- [x] **Step 1: 写失败测试**：fake store `listEnabledJobs` 挂起并返回一个遗漏 scheduled 作业；调用 `start()`，期间 `stop()`，release 后 `await start()`；断言 executeJob 未被调用且 running=false。
- [x] **Step 2: 验证失败**：当前 catchUp 仍 launchJob 执行作业。
- [x] **Step 3: 最小实现**：两处 running 检查。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- listEnabledJobs 挂起期间 stop ⇒ 不 launch 任何遗漏作业、executeJob 0 次；
- 筛选阶段 await（如 once 过期 updateJobState）期间 stop ⇒ launch 前中止；
- 正常启动 catchUp 行为/指标/排序不变；
- start post-catchUp 检查保持；
- cron 全量测试通过。

## Review Focus

- 检查位于 await listEnabledJobs 之后、missed 构建之前；
- 第二处检查位于 launch 循环之前（不改变 toRun 计算）；
- catchUp 外层 try/catch/OTel span 收尾保持；
- stop 清 timers/lock/inFlight 语义不变；
- 不改变 catchUp 的 once 宽限期/过期收敛逻辑。
