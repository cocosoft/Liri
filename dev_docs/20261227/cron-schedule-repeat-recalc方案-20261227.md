# 调度类型切换 repeat 重算方案

- Issue: [#1183](https://github.com/cocosoft/Liri/issues/1183) `[bug] 调度类型切换未重算 repeat，已完成 once 任务改调度后无法重新启用`
- 日期：2026-12-27
- 关联文件：`packages/tasks/src/tasks/cron/CronService.ts`、`app/tests/tasks/cron/cronScheduleChangeRepeat.test.ts`

## 目标

`CronService.update` 修改调度规则时，使 `repeat` 与新 schedule 语义一致：

- once：times=1；
- rrule：times=parsed.count ?? null；
- cron/interval：times=null；
- 发生 schedule kind 切换，或新 kind 为 once/rrule 时，重置 completed=0；
- 同 kind cron/interval 的表达式编辑保持现有 repeat（不破坏显式 repeat）。

这样已完成 once 任务改回 cron 后 repeat 耗尽校验通过，可显式 enabled:true 重新启用。

## 方案

### Task 1（TDD）：scheduleChanged 重算 repeat

**Files:**
- Modify: `packages/tasks/src/tasks/cron/CronService.ts`
- Test: 新建 `app/tests/tasks/cron/cronScheduleChangeRepeat.test.ts`

**行为：**
```ts
if (scheduleChanged) {
  const req = mergeScheduleRequest(existing.schedule, patch);
  const normalized = normalizeCronSchedule(req, nowMs, appTimezone);
  updated.schedule = normalized.schedule;
  updated.scheduleDisplay = normalized.schedule.display;
  const kindChanged = normalized.schedule.kind !== existing.schedule.kind;
  let derivedTimes: number | null = null;
  if (normalized.schedule.kind === 'once') {
    derivedTimes = 1;
  } else if (normalized.schedule.kind === 'rrule' && normalized.schedule.rrule) {
    const parsed = parseRRule(normalized.schedule.rrule);
    derivedTimes = parsed.count ?? null;
  }
  if (
    kindChanged ||
    normalized.schedule.kind === 'once' ||
    normalized.schedule.kind === 'rrule'
  ) {
    updated.repeat = { times: derivedTimes, completed: 0 };
  }
  nextFromSchedule = normalized.nextRunAt;
}
```
- 替换原 once/rrule 零散 repeat 更新逻辑；
- 其他 update 状态分支不变（wantResume 仍校验 isRepeatExhausted(updated.repeat)）。

**Steps:**
- [x] **Step 1: 写失败测试**
  - 创建 future once 任务，scheduler.runJob 成功完成（completed/enabled=false/repeat.completed=1/times=1）；service.update({scheduleMode:'cron', expression:'0 9 * * *', enabled:true}) 应成功 scheduled/enabled=true/repeat.times=null/completed=0/nextRun=09:00Z。
  - interval→once→cron 切换 repeat.times 依次 null→1→null。
- [x] **Step 2: 验证失败**：当前 once 改 cron 后 times 仍 1，wantResume 被 repeat 耗尽校验拒绝。
- [x] **Step 3: 最小实现**：scheduleChanged 重算 repeat。
- [x] **Step 4: 验证通过**：新测试 + cron 全量。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 已完成 once 改 cron + enabled:true 成功重新启用，repeat times=null/completed=0；
- interval→once→cron repeat.times 依次 null/1/null；
- rrule count 切换正确设置 times（含移除 count → null）；
- 同 kind cron 表达式编辑仍保留 repeat 语义；
- paused/completed/failed 改调度不自动启用（#905）不回归；
- cron 全量测试通过。

## Review Focus

- kindChanged 判断基于 existing.schedule.kind 与 normalized.schedule.kind；
- once/rrule 同 kind 编辑也重置 completed=0（重新计数）；
- cron/interval 同 kind 编辑不强制清空显式 repeat（保持兼容）；
- 替换旧 once/rrule repeat 更新块，避免重复覆盖；
- 不改 wantResume/状态分支。
