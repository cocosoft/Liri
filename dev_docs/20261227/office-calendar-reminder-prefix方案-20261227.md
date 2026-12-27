# 日程提醒作业归属前缀匹配修复方案

- Issue: [#517](https://github.com/cocosoft/Liri/issues/517) `[bug] 日程提醒清理按前缀匹配作业，ev-1 会误删 ev-10 等前缀 ID 的提醒`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ScheduleHook.ts`
- 测试：`app/tests/calendar/scheduleHookReminderGuard.test.ts`

## 目标

删除/改期日程时只清理属于目标事件 ID 的 `cal-reminder-<id>-<minutes>m` 作业，不误删前缀相同的其它日程提醒。

## 方案

- `deleteRemindersForEvent` 前缀从 `cal-reminder-${eventId}` 改为带分隔符的 `cal-reminder-${eventId}-`；
- 测试：`scheduleHookReminderGuard.test.ts` 新增同时创建 `ev-1` 与 `ev-10` 提醒后删除 `ev-1`，断言仅删除 `ev-1` 作业、`ev-10` 保留。

## 实施结果（2026-12-27）

- 已修复；`scheduleHookReminderGuard` + 日历聚合测试共 21 pass；office/app ESLint 与相关文件 typecheck 无错误。
