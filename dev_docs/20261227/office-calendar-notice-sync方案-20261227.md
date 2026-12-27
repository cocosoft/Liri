# 日程更新与通知中心同步修复方案

- Issue: [#555](https://github.com/cocosoft/Liri/issues/555) `[bug] 日程改期/改标题后通知中心产生重复通知且旧通知未消除`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ScheduleHook.ts`
- 测试：`app/tests/calendar/scheduleHookReminderGuard.test.ts`

## 目标

日程改期/改标题/改描述/改地点后：旧未读通知被消除、仅生成一条最新通知（不重复），进入完成/取消终态时同时消除通知。

## 方案

- `onCalendarUpdated` 的 `contentChanged` 覆盖 `start/end/summary/description/location/reminderMinutes` 变化；
- 活跃事件需要重建时：`deleteRemindersForEvent` → `_dismissCalendarNotice(prevId)` → `publish(EVENT_CREATED)`，新通知统一由 `onCalendarCreated` 创建；移除原先额外的 `_pushCalendarNotice(newEvent)` 调用（避免与重新发布的 EVENT_CREATED 产生两条通知）；
- 终态分支：删除提醒后同样 `_dismissCalendarNotice(prevId)`；
- 测试：`withHook` 的 noticeSink 记录 `resolveBySourceRef`；新增改期/改标题用例断言旧通知 resolve 1 次、总通知数初始 1 → 更新后 2 且标题为新标题。

## 实施结果（2026-12-27）

- 已修复；`scheduleHookReminderGuard` 16 pass；日历后端相关 7 文件 46 pass；office/app ESLint 与相关文件 typecheck 无错误。
