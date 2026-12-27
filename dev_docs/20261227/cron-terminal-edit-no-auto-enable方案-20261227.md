# 终态/失败任务修改调度不自动启用方案

- Issue: [#905](https://github.com/cocosoft/Liri/issues/905) `[bug] 已完成或失败任务仅修改调度规则时被静默重新启用`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronService.ts`、`app/tests/tasks/cron/cronTerminalEditScheduleNoAutoEnable.test.ts`

## 目标

`completed`/`failed` 任务在 `enabled` 未显式变为 true 时，修改调度规则只更新 schedule，保持原状态与 `enabled=false`、`nextRunAt` 为空；显式传 `enabled: true` 时仍按现有 wantResume 规则恢复 scheduled。

## 方案

### Task 1（TDD）：scheduleChanged 分支不自动启用终态/failed

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronService.ts`
- Test: 新建 `app/tests/tasks/cron/cronTerminalEditScheduleNoAutoEnable.test.ts`

**行为：**
- `update` 的 `else if (scheduleChanged)` 分支：
  - 原逻辑中 `existing.state === completed || failed` 自动置 scheduled/enabled/nextRun 删除；
  - 改为：对 completed/failed 仅保持 state/enabled（已为 false）且不写 nextRun（`updated.nextRunAt = undefined`），schedule/scheduleDisplay/repeat 已在前文 normalize 更新；
  - paused 分支与其他 state 分支不变；
  - 显式 `patch.enabled === true` 仍进入 `wantResume`（completed + scheduleChanged 可恢复）；
  - 显式 `patch.enabled === false` 仍走 wantPause（failed 可转 paused，completed 仍抛不能暂停）。

**Steps:**
- [x] **Step 1: 写失败测试**：completed 任务 update({expression:'0 11 * * *'}) ⇒ state completed/enabled=false/nextRunAt=undefined/schedule.expr 更新；failed 同理 0 12；completed 同 patch `{expression:'0 12 * * *', enabled:true}` ⇒ schedule 更新为 0 12 且 scheduled/enabled=true/nextRun 12:00。
- [x] **Step 2: 验证失败**：当前 completed/failed 仅改 expression 被自动置 scheduled/enabled=true。
- [x] **Step 3: 最小实现**：scheduleChanged 分支对 completed/failed 不自动启用。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- completed/failed 仅改 schedule：保持终态/failed、enabled=false、nextRunAt undefined，schedule 已更新；
- completed + enabled:true + scheduleChanged：恢复 scheduled/enabled=true/nextRun 正确；
- paused/enabled/scheduled 的 scheduleChanged 行为不回归；
- 非法 expression 仍不落库；
- cron 全量测试通过。

## Review Focus

- wantResume 分支在 scheduleChanged 之前执行，显式启用路径不受影响；
- completed/failed 在 scheduleChanged 分支设置 `updated.nextRunAt = undefined`（不残留旧 nextRun）；
- paused 分支保持 enabled=false/nextRun undefined；
- 不修改 CronJobStore 状态校验；
- repeat 耗尽校验仍只在 wantResume 触发。
