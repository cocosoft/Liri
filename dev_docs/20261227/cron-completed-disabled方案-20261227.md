# 完成任务 enabled 字段收敛方案

- Issue: [#784](https://github.com/cocosoft/Liri/issues/784) `[bug] 已完成任务仍 enabled=true，显示禁用操作且点击报错`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronJobStore.ts`、`app/tests/tasks/cron/cronCompletedDisablesJob.test.ts`

## 目标

任务进入 `completed` 终态时统一 `enabled=false`、`next_run_at=NULL`，避免已完成任务被统计为启用、UI 显示“禁用”并点击报错；恢复/重新启用路径保持（修改调度规则后置 enabled=true）。

## 方案

### Task 1（TDD）：completed 收尾同步 enabled=0

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronJobStore.ts`
- Test: 新建 `app/tests/tasks/cron/cronCompletedDisablesJob.test.ts`

**行为：**
- `finishJobRun(jobId, 'completed')` SQL：`SET state='completed', enabled=0, next_run_at=NULL, updated_at=? WHERE id=? AND state='running'`。
- `updateJobState(jobId, 'completed')` SQL：`SET state=?, enabled=0, next_run_at=NULL, updated_at=? WHERE id=? AND state=?`。
- `updateJobState` 同状态 completed 自愈：若 job.enabled !== false，也需置 enabled=0？本次可在同状态分支补一次字段级更新（或复用 SQL）；至少转移路径必须收敛。
- 保存/恢复路径不变：`CronService.update` scheduleChanged 对 completed 置 `updated.enabled=true` 并 upsert；`resume` 仍拒绝 completed 无调度修改。

**Steps:**
- [x] **Step 1: 写失败测试**：真实 store 写入 enabled=true scheduled 任务：
  - 构造 repeat.times=1 任务用 scheduler.runJob 执行成功 ⇒ 读取 state=completed、enabled=false、nextRunAt=undefined；
  - 另一 scheduled 任务调用 store.updateJobState(id,'completed') ⇒ loaded enabled=false、nextRunAt=undefined。
- [x] **Step 2: 验证失败**：当前 completed 但 enabled=true。
- [x] **Step 3: 最小实现**：finishJobRun/updateJobState completed SQL 加 enabled=0。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- scheduler repeat 完成收尾后 state=completed/enabled=false/nextRunAt=undefined；
- updateJobState completed 后 enabled=false/nextRunAt=undefined；
- completed 修改调度规则重新启用路径仍 enabled=true/scheduled；
- paused/failed/scheduled 行为不回归；
- cron 全量测试通过。

## Review Focus

- finishJobRun 仍保留 WHERE state='running' CAS；
- updateJobState completed 仍保留 WHERE state=? CAS 与状态转移校验；
- 同状态完成自愈只处理 enabled/nextRun 字段；
- 不改前端 #762 的 omit enabled 逻辑；
- 不改变 failed 的 enabled=0/nextRun 清理。
