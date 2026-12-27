# 同状态 enabled 更新兼容方案

- Issue: [#752](https://github.com/cocosoft/Liri/issues/752) `[bug] 编辑任务时 enabled 同状态更新触发非法状态转移导致保存失败`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronService.ts`、`app/tests/tasks/cron/cronUpdateSameEnabledState.test.ts`

## 目标

`CronService.update` 支持幂等的同状态 `enabled` 更新：

- 已启用（scheduled）任务 `update({ enabled: true, ... })` 成功更新字段并保持 scheduled，可重算 nextRun；
- 已暂停（paused）任务 `update({ enabled: false, ... })` 成功更新字段并保持 paused/nextRun 为空；
- 真实状态切换（scheduled→paused、paused→scheduled、failed→scheduled）仍走状态机校验。

## 方案

### Task 1（TDD）：wantPause/wantResume 同状态分支

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronService.ts`
- Test: 新建 `app/tests/tasks/cron/cronUpdateSameEnabledState.test.ts`

**行为：**
- `wantPause`：
  - 仅 `existing.state !== CRON_JOB_STATE.paused` 时调用 `validateCronTransition(existing.state, paused)`；
  - 仍置 paused/enabled=false/nextRun=undefined/pausedAt/pausedReason（幂等）。
- `wantResume`：
  - 仅 `existing.state !== completed && existing.state !== scheduled` 时调用 `validateCronTransition(existing.state, scheduled)`；
  - 仍计算 next（nextFromSchedule 优先，其次 computeScheduleNextRun）、置 scheduled/enabled=true、清 pausedAt/pausedReason。
- completed 特殊错误与 repeat 耗尽校验保持不变。

**Steps:**
- [x] **Step 1: 写失败测试**
  - 创建 scheduled 任务，update({name, enabled:true}) 成功且 state=scheduled/enabled=true；update({expression, enabled:true}) 重算 nextRun。
  - 创建后 pause，update({name, enabled:false}) 成功且保持 paused/enabled=false/nextRun=undefined。
- [x] **Step 2: 验证失败**：当前两次 update 均抛非法状态转移。
- [x] **Step 3: 最小实现**：同状态跳过 transition 校验。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- scheduled + enabled:true 更新成功，字段更新、nextRun 保持/重算正确；
- paused + enabled:false 更新成功，保持 paused 且 nextRun 为空；
- scheduled + enabled:false、paused + enabled:true 真实切换仍正常；
- completed 启用限制、repeat 耗尽阻止恢复不回归；
- cron 全量测试通过。

## Review Focus

- 同状态判断用 CRON_JOB_STATE 常量而非字符串；
- wantPause 对 paused 仍允许 patch.pausedReason 更新；
- wantResume 对 scheduled 仍重算 next（scheduleChanged 时用 nextFromSchedule）；
- completed+enabled:true 且无 scheduleChanged 仍抛原错误；
- isRepeatExhausted 仍在 wantResume 前校验。
