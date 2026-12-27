# 日历提醒前端设置与显式空提醒持久化方案

- Issue: [#88](https://github.com/cocosoft/Liri/issues/88) `[enhancement] 日历弹窗支持设置提醒并持久化「不提醒」`
- 日期：2026-12-27
- 关联文件：
  - 后端：`packages/office/src/office/calendar/api/calendarApiService.ts`、`ICalParser.ts`、`CalendarTool.ts`、`ScheduleHook.ts`
  - 前端：`client/src/types/office.ts`、`components/views/office/CalendarAddDialog.tsx`、`OfficeCalendarPage.tsx`、`client/src/i18n/locales/{zh,en}/workspace-office.ts`
  - 测试：`app/tests/calendar/calendarApiService.test.ts`、`scheduleHookReminderGuard.test.ts`、`packages/office/src/office/calendar/CalendarTool.test.ts`、`client/src/components/views/office/__tests__/CalendarAddDialog.test.tsx`

## 目标

1. 日历弹窗可设置提醒：不提醒 / 提前 5、15、30、60 分钟 / 提前 1 天；新建默认 15 分钟；编辑回显现有提醒（含空数组/多值/自定义值）。
2. 「不提醒」以显式空数组 `[]` 与旧数据 `undefined`（默认 15 分钟）区分，并在 `.ics` 中持久化，刷新/改期后不丢失。

## 方案

### Task 1（TDD）：后端显式空提醒

- `calendarApiService.addCalendarEvent`：
  - 保留 `minutesBefore`（正数）既有行为；
  - 读取 `reminderMinutes`：数组则映射 `Number` 并过滤 `Number.isFinite > 0`（`[]` 保持 `[]`）；否则若有 `minutesBefore` 则 `[minutesBefore]`，否则 `undefined`；
  - 将派生 `reminder` 与 `reminderMinutes` 传给 `cal.add`。
- `ICalParser`：
  - 解析 `X-LIRI-REMINDER-MINUTES:` 时即使为空值也设置 `reminderMinutes = []`（显式无提醒）；缺失该行保持 `undefined`；
  - 导出条件从「非空」改为 `event.reminderMinutes !== undefined`，空数组导出空值行 `X-LIRI-REMINDER-MINUTES:`。
- `CalendarTool.add` 已用 `args.reminderMinutes ?? ...`，`[]` 会原样保留；`ScheduleHook.onCalendarCreated` 的 `reminderMinutes ?? [15]` 对 `[]` 不建作业（已验证逻辑，补测试）。
- 测试：
  - `calendarApiService.test.ts`：`addCalendarEvent` 透传 `reminderMinutes: [30]` 与 `[]`；
  - `CalendarTool.test.ts`：`reminderMinutes: []` add→list 往返为 `[]`；
  - `scheduleHookReminderGuard.test.ts`：`createdPayload(..., [])` 不创建任何作业。

### Task 2（TDD）：前端提醒下拉

- `client/src/types/office.ts`：`CalendarEventItem` 增加 `reminderMinutes?: number[]`。
- `CalendarAddDialog`：
  - 表单类型增加 `reminderMinutes?: number[]`；
  - 状态 `reminderSelection: string`：新建默认 `"15"`；编辑时 `[]` → `"none"`、`[n,...]` → `join(",")`、`undefined` → `"15"`；
  - 下拉选项：`none`（不提醒）、5/15/30/60/1440 分钟；若 `initialData.reminderMinutes` 含自定义值一并加入选项并排序；
  - 提交时解析：`"none"` → `[]`，否则拆分逗号转正整数数组；
  - `reset()` 同步重置该状态。
- `OfficeCalendarPage`：
  - `handleSaveEvent` / `handleUpdateEvent` 在 `data.reminderMinutes !== undefined` 时透传；
  - 编辑弹窗 `initialData` 增加 `reminderMinutes: editingEvent.reminderMinutes`。
- i18n `workspace-office.ts`（zh/en 同步）：`calLabelReminder`、`calReminderNone`、`calReminderMinutesBefore`、`calReminderOneDay`。
- 测试：`CalendarAddDialog.test.tsx`：
  - 新建默认提交 `reminderMinutes: [15]`；
  - 选择「不提醒」提交 `[]`；
  - 编辑 `initialData.reminderMinutes: [30]` 回显预选 30 并在修改为 60 后提交 `[60]`。

## 验收标准

- 新建「不提醒」→ `.ics` 有空 `X-LIRI-REMINDER-MINUTES:` 行，`list()` 回 `[]`，`ScheduleHook` 不建提醒；改期后仍不提醒；
- 新建 30 分钟/1 天 → 改期后仍保留；
- 旧 `.ics` 无提醒行时行为不变（默认 `[15]`）；
- 编辑弹窗回显并修改提醒；
- 后端测试、前端测试、client typecheck/ESLint、app typecheck/office ESLint 通过。

## 明确不做

- 不实现多个提醒的可视化组合编辑（保留现有数组往返能力，UI 单选；自定义初始值可在选项中原样展示并保存）。
- 不调整通知中心行为。

## 实施结果（2026-12-27）

- 后端：`ICalParser` 空值行 `X-LIRI-REMINDER-MINUTES:` 往返为 `[]`（缺行仍 `undefined`）；`calendarApiService.addCalendarEvent` 支持 `reminderMinutes` 数组（过滤正数、支持 `[]`），保留 `minutesBefore` 兼容；`ScheduleHook` 对 `[]` 不建提醒。
- 前端：`CalendarEventItem` 增加 `reminderMinutes`；`CalendarAddDialog` 新增「提醒」下拉（不提醒 / 5 / 15 / 30 / 60 / 1 天，默认 15，编辑回显空数组/多值/自定义值）；`OfficeCalendarPage` 新建/编辑透传 `reminderMinutes`；zh/en i18n 同步。
- 测试：后端 `calendarApiService` / `CalendarTool` / `scheduleHookReminderGuard` 共 26 pass；前端 office 全量 48 文件 364 pass（`CalendarAddDialog.test.tsx` 5 pass）；`client`/`app` `tsc --noEmit` 通过；相关 ESLint 0 error；`i18n:check` 100% 覆盖。
- 关联 issue：#88（提交 `Fixes #88` 后关闭）。
