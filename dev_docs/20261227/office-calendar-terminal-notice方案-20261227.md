# 新建终态日程通知抑制修复方案

- Issue: [#706](https://github.com/cocosoft/Liri/issues/706) `[bug] 新建即完成/取消的日程仍向通知中心推送未读通知`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ScheduleHook.ts`
- 测试：`app/tests/calendar/scheduleHookReminderGuard.test.ts`

## 目标

新建即终态（`completed` / `cancelled`）的日程既不创建 Cron 提醒，也不在通知中心创建未读通知；正常新建日程通知行为不变。

## 方案

- `ScheduleHook.onCalendarCreated()` 中 `_pushCalendarNotice(event)` 收拢到 `if (!skipReminders)` 分支（与跳过提醒创建保持同一口径）；
- 测试：既有「新建即已完成/取消」用例增加异步 tick 后 `notices` 长度为 0 的断言。

## 实施结果（2026-12-27）

- 已修复；`scheduleHookReminderGuard` 16 pass，日历相关 4 文件 26 pass；office ESLint 无错误。
