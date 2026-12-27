# 日历时间范围校验修复方案

- Issue: [#415](https://github.com/cocosoft/Liri/issues/415) `[bug] 日历创建/编辑未校验时间范围，结束早于开始或非法时间仍可保存`
- 日期：2026-12-27
- 关联文件：
  - 后端：`packages/office/src/office/calendar/CalendarError.ts`、`timeRange.ts`（新）、`CalendarTool.ts`、`api/calendarApiService.ts`
  - 前端：`client/src/components/views/office/CalendarAddDialog.tsx`、`client/src/i18n/locales/{zh,en}/workspace-office.ts`
- 测试：`packages/office/src/office/calendar/CalendarTool.test.ts`、`app/tests/calendar/calendarApiService.test.ts`、`client/src/components/views/office/__tests__/CalendarAddDialog.test.tsx`

## 目标

创建/编辑日程时拒绝非法时间与 `end < start`：后端返回 400 语义错误且不落盘/不修改原事件；前端弹窗内提示并阻止保存，修正后可保存。

## 方案

- `CalendarErrorCode` 扩展 `INVALID_TIME | INVALID_RANGE`；新增 `assertValidEventTimes(start, end)`：
  - 时间 `new Date(...)` 非法 ⇒ `CalendarError('INVALID_TIME', '日程时间格式无效')`；
  - `end < start` ⇒ `CalendarError('INVALID_RANGE', '结束时间不能早于开始时间')`。
- `CalendarTool.add()`（end 缺省回退 start 后）与 `update()`（合并后的完整事件、写盘前）调用校验，失败不落盘。
- `calendarApiService.addCalendarEvent()` 预校验 start/end，非法返回 `{ ok:false, reason:'invalid-time', message }`（handler 400）；PUT 更新由 `CalendarTool.update` 抛 `CalendarError`，经统一错误映射返回 400。
- `CalendarAddDialog` 提交前校验，失败设置 `formError` 并在弹窗内展示、不调用 `onSave`；为开始/结束输入补 `aria-label`；同步 zh/en i18n（`calInvalidTime` / `calEndBeforeStart`）。
- 测试：后端 add/update 非法时间与 end<start 拒绝且不落盘/不修改；api add 返回 invalid-time；前端 end<start 阻止保存并提示、修正后保存成功、overdue 等既有用例不回归。

## 实施结果（2026-12-27）

- 已修复；日历后端相关 5 文件 40 pass；`CalendarAddDialog.test.tsx` 7 pass；office ESLint 0 error（既有 `any` warning）；client typecheck 通过；i18n 检查 100%。
