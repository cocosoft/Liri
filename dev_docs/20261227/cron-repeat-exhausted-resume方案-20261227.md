# 重复次数耗尽任务恢复保护方案

- Issue: [#625](https://github.com/cocosoft/Liri/issues/625) `[bug] 重复次数已耗尽任务仍可通过 resume/enabled 恢复执行`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronService.ts`、`app/tests/tasks/cron/cronRepeatExhaustedResume.test.ts`

## 目标

当 `repeat.times !== null && repeat.completed >= repeat.times` 时，禁止通过 `resume` 或 `update({ enabled: true })` 把任务恢复为可调度状态；同一次 update 上调 `repeat.times` 允许恢复。

## 方案

### Task 1（TDD）：重复耗尽校验

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronService.ts`
- Test: 新建 `app/tests/tasks/cron/cronRepeatExhaustedResume.test.ts`

**行为/接口：**
- 辅助 `isRepeatExhausted(repeat)`：`times !== null && completed >= times`。
- `resume(id)`：computeScheduleNextRun 前校验 existing.repeat，耗尽抛 `CronValidationError('任务已执行完设定次数，需修改重复次数/调度规则后重新启用')`；不修改库。
- `update(patch)` 的 `wantResume` 分支：校验 `updated.repeat`（合并 patch 后）；耗尽抛同类错误；同 patch 提高 `repeat.times` 后可恢复。
- 不影响正常 pause/resume、completed 任务需修改调度规则的限制。

**Steps:**
- [x] **Step 1: 写失败测试**
  - create(enabled=false, repeat.times=1, completed=1) 后 resume 拒绝且保持 paused；
  - update({enabled:true}) 拒绝且保持 paused；
  - update({enabled:true, repeat:{times:2}}) 恢复 scheduled/enabled。
- [x] **Step 2: 验证失败**：当前 resume/update 均成功（越限恢复）。
- [x] **Step 3: 最小实现**：重复耗尽校验。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- paused 且 repeat 耗尽：resume/update enabled=true 抛 CronValidationError，库状态不变；
- 同 patch 提高 repeat.times 后可恢复；
- repeat.times=null（无限次）不受影响；
- 已有 completed 任务恢复限制与正常 pause/resume 不回归；
- cron 全量测试通过。

## Review Focus

- `repeat.completed >= repeat.times` 使用 ≥；
- update 校验合并后的 repeat，允许同 patch 提高 times；
- 拒绝对库无副作用；
- 错误文案明确提示修改重复次数/调度规则；
- 不修改 CronJobStore/状态机。
