# 日历状态变更与提醒生命周期修复方案

- Issue: [#329](https://github.com/cocosoft/Liri/issues/329) `[bug] 日程标记完成/取消后提醒不取消，恢复活跃状态也不重建提醒`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarEventBus.ts`、`CalendarTool.ts`、`ScheduleHook.ts`
- 测试：`packages/office/src/office/calendar/CalendarTool.test.ts`、`app/tests/calendar/scheduleHookReminderGuard.test.ts`

## 目标

日程进入 `completed` / `cancelled` 终态时移除提醒作业且不再重建；从终态恢复活跃时重建提醒；新建即终态不创建提醒；状态变更统一维护 `statusUpdatedAt` / `completedAt`。

## 方案

- `CalendarEventBus`：创建/更新载荷事件增加可选 `status?: EventStatus`。
- `CalendarTool`：
  - `add` 的 `EVENT_CREATED` 与 `toUpdatedEventPayload` 透传 `status`；
  - `update` / `updateStatus` 统一状态时间：变更写 `statusUpdatedAt`，进入 `completed` 写 `completedAt`，切离 `completed` 清空 `completedAt`；
  - `updateStatus` 修改后发布 `EVENT_UPDATED`。
- `ScheduleHook`：
  - `onCalendarCreated`：事件已为终态时跳过提醒创建；
  - `onCalendarUpdated`：新事件为终态时删除现有提醒且不重建（即使时间/标题同时变化）；时间/标题/提醒分钟数变化或从终态恢复活跃时重建。
- 测试：CalendarTool 覆盖 `updateStatus` 发布与 `completedAt` 维护；ScheduleHook 覆盖完成/取消移除、终态改时间不重建、恢复 pending 重建、新建即终态不建。

## 实施结果（2026-12-27）

- 已按方案修复；CalendarTool / scheduleHookReminderGuard / calendarApiService 共 32 pass；office/mail 相关文件 typecheck 无错误（工作区并行任务错误与本次无关）；相关 ESLint 0 error（既有 `any` warning）。
