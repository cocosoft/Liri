# 日历删除不存在事件返回 404 修复方案

- Issue: [#881](https://github.com/cocosoft/Liri/issues/881) `[bug] 删除不存在的日程静默成功返回 200，而非 404（与更新/导出/状态接口不一致）`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarTool.ts`
- 测试：`CalendarTool.test.ts`、`app/tests/calendar/calendarHandlerErrors.test.ts`

## 目标

删除不存在的事件与更新/导出/状态接口一致，抛出 `CalendarError('NOT_FOUND')` 并由 HTTP 层映射 404；存在的事件删除逻辑保持。

## 方案

- `CalendarTool.delete(id)` 在 `resolveEventPath(id)` 后校验文件存在性，不存在时抛 `new CalendarError('NOT_FOUND', \`日程 ${id} 不存在\`)`；
- 存在时保持原有读取、发布 `EVENT_DELETED` 与 `unlinkSync` 逻辑；
- 测试：
  - `CalendarTool.test.ts`：`delete('no-such-event')` rejects `/不存在/`；
  - `calendarHandlerErrors.test.ts`：`handleCalendarDelete` 不存在日程 ⇒ 404 且 message 含「不存在」。

## 实施结果（2026-12-27）

- 已修复；`CalendarTool` / `calendarHandlerErrors` / `calendarApiService` 共 29 pass；office/app ESLint 0 error（仅既有 any warning）；相关文件 typecheck 无错误。
