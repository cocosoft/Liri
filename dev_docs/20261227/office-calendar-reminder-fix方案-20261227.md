# 日历提醒分钟数持久化与更新联动修复方案

- Issue: [#81](https://github.com/cocosoft/Liri/issues/81) `[bug] 日历提醒分钟数未持久化，改期/编辑后提醒丢失或仍用旧标题`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ICalParser.ts`、`CalendarTool.ts`、`CalendarEventBus.ts`、`ScheduleHook.ts`、`app/tests/calendar/scheduleHookReminderGuard.test.ts`、`packages/office/src/office/calendar/CalendarTool.test.ts`

## 目标

1. 日程的 `reminderMinutes` 随 `.ics` 持久化并在 `list()`/`update()` 后保留。
2. 改期、修改标题、修改提醒分钟数后，Cron 提醒按最新时间/标题/分钟数重建，不再回退默认 15 分钟或保留旧标题。
3. 移除 `CalendarTool.registerReminder` 的假注册日志/死代码，`reminder` 单参数调用也能派生 `reminderMinutes`。

## 方案

### Task 1（TDD）：ICalParser 持久化提醒分钟数

- `ICalParser.export`：`reminderMinutes` 非空时输出 `X-LIRI-REMINDER-MINUTES:<n1>,<n2>`。
- `ICalParser.parse`：读取 `X-LIRI-REMINDER-MINUTES:`，按逗号拆分并过滤非有限/非正数；解析到至少一个值才写入 `reminderMinutes`。
- 旧 `.ics` 无该字段 ⇒ `reminderMinutes` 保持 `undefined`（下游默认 `[15]`，兼容现状）。

### Task 2（TDD）：CalendarTool 归一化与移除假注册

- `add`：`reminderMinutes = args.reminderMinutes ?? (args.reminder ? [args.reminder.minutesBefore] : undefined)`，同时用于事件对象、`.ics` 与 `EVENT_CREATED` payload。
- 删除 `registerReminder` 私有方法及调用（无实际调度，仅误导日志）；提醒统一由 `ScheduleHook` 根据事件总线 `reminderMinutes` 创建。
- `update`：合并更新后发布 `EVENT_UPDATED` 时，`prevEvent/newEvent` 携带 `description`、`location`、`reminderMinutes`（保留持久化值，更新可改 `reminderMinutes`）。

### Task 3（TDD）：CalendarEventBus + ScheduleHook 更新联动

- `CalendarEventUpdatedPayload.prevEvent/newEvent` 扩展可选 `description?`、`location?`、`reminderMinutes?: number[]`。
- `ScheduleHook.onCalendarUpdated`：
  - 计算 `timeChanged`（start/end）、`summaryChanged`、`reminderChanged`（数组内容比较）；
  - 任一变化 ⇒ 删除旧 `cal-reminder-<id>-*` 作业并发布 `EVENT_CREATED`，payload 带 `event: newEvent` 与 `reminderMinutes: newEvent.reminderMinutes`；
  - `timeChanged` 时保持原有 `_pushCalendarNotice(newEvent)` 行为；
  - 旧数据 `reminderMinutes` 为 `undefined` 时由 `onCalendarCreated` 回退 `[15]`。

### 测试

- `packages/office/src/office/calendar/CalendarTool.test.ts`：
  - `add` 带 `reminderMinutes: [30, 1440]` → `list()` 仍为 `[30, 1440]`；
  - `add` 仅带 `reminder: { minutesBefore: 45 }` → 事件/列表派生 `[45]`；
  - `update` 修改标题/时间后 `list()` 仍保留原 `reminderMinutes`。
- `app/tests/calendar/scheduleHookReminderGuard.test.ts`：
  - 改期重建保留自定义 `reminderMinutes`（30m 作业，非 15m）；
  - 仅改标题重建后 Cron 作业名称/提示包含新标题；
  - 修改 `reminderMinutes`（15 → 45）重建为 45m 作业且旧 15m 被删除；
  - 旧 payload 无 `reminderMinutes` 仍默认 15m（既有用例覆盖）。

## 验收标准

- `.ics` 包含 `X-LIRI-REMINDER-MINUTES` 且 `add → list / update → list` 往返不丢；
- 改期/改标题/改提醒分钟数后 `cal-reminder-*` 作业与最新事件一致；
- 无 `reminderMinutes` 的旧 `.ics`/旧更新载荷保持默认 `[15]` 行为；
- CalendarTool / ScheduleHook 相关测试、app typecheck、office ESLint 通过。

## 明确不做

- 不调整 `OfficeCalendarPage` / `CalendarAddDialog` 的前端提醒设置 UI（当前仅 API/AI 工具支持提醒，另立增强事项）。
- 不处理通知中心已有通知的标题刷新（保持既有 `timeChanged` 时推送行为）。

## 实施结果（2026-12-27）

- `ICalParser`：解析/导出 `X-LIRI-REMINDER-MINUTES`（逗号分隔正整数，非法值过滤）。
- `CalendarTool`：`add` 从 `reminder` 派生 `reminderMinutes` 并随 `.ics`/事件总线透传；移除无调度的 `registerReminder` 假注册日志；`update` 的 `EVENT_UPDATED` 载荷携带 `description/location/reminderMinutes`。
- `CalendarEventBus`：更新载荷类型扩展可选的 `description/location/reminderMinutes`。
- `ScheduleHook.onCalendarUpdated`：时间/标题/提醒分钟数变化均重建提醒并透传 `reminderMinutes`；`undefined` 仍由 `onCalendarCreated` 回退默认 `[15]`。
- 测试：`CalendarTool.test.ts` 8 pass；`scheduleHookReminderGuard.test.ts` 9 pass；`calendarApiService.test.ts` 7 pass（共 24 pass）；`app` `tsc --noEmit` 通过；office ESLint 0 error（既有 `any` warning 未新增）。
- 关联 issue：#81（提交 `Fixes #81` 后关闭）。
