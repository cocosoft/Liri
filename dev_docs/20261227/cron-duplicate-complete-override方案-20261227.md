# 移除重复 completeJob 收尾方案

- Issue: [#1063](https://github.com/cocosoft/Liri/issues/1063) `[bug] persistRunOutcome 后重复 completeJob 覆盖运行中暂停/失败自动禁用状态`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronScheduler.ts`、`app/tests/tasks/cron/cronDuplicateCompleteOverride.test.ts`

## 目标

运行结束状态只由 `persistRunOutcome` 收敛一次：repeat 达标成功完成正常收尾，运行中暂停/失败自动禁用保持 paused，不再被二次 `completeJob` 覆盖。

## 方案

### Task 1（TDD）：删除 runJobInner 重复 completeJob

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronScheduler.ts`
- Test: 新建 `app/tests/tasks/cron/cronDuplicateCompleteOverride.test.ts`

**行为：**
- 删除 `runJobInner` 中：
```ts
if (job.repeat.times !== null && job.repeat.completed + 1 >= job.repeat.times) {
  await this.completeJob(job.id);
}
```
- `persistRunOutcome` 保持 `willComplete => nextState completed` 与 `autoDisabled`/`pausedDuringRun` 跳过 finalize；
- 运行日志 recording 仍正常执行。

**Steps:**
- [x] **Step 1: 写失败测试**
  - 真实 store + service timezone UTC；repeat times=1 任务 executeJob 中 `service.pause`；runJob 后断言 state=paused/enabled=false/nextRunAt=undefined/pausedReason 用户暂停；
  - repeat times=1 maxConsecutiveErrors=1 任务 executeJob 返回失败；runJob 后断言 state=paused/pausedReason 含“连续失败 1 次（上限 1）”/enabled=false/nextRunAt=undefined。
- [x] **Step 2: 验证失败**：当前两条都被 completeJob 改成 completed。
- [x] **Step 3: 最小实现**：删除重复 completeJob 块。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 运行中暂停的 once/repeat-final 任务结束保持 paused；
- 最终一次失败自动禁用任务保持 paused 与 pausedReason；
- 正常 repeat 达标成功仍 completed/enabled=false/nextRunAt 空；
- completed 状态广播不重复；
- cron 全量测试通过。

## Review Focus

- 删除块不含其他逻辑（repeat 计数已由 persistRunOutcome 的 incrementRepeatCompleted 完成）；
- 正常 once 成功完成仍由 persistRunOutcome -> finalizeRunState(completed) 完成；
- 运行日志记录保留；
- 不改 persistRunOutcome/completeJob 方法本身；
- 测试不依赖 fake store 调用次数。
