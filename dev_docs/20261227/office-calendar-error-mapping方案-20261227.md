# 日历接口错误码映射修复方案

- Issue: [#391](https://github.com/cocosoft/Liri/issues/391) `[bug] 日历接口对非法 ID/不存在日程返回 500，且状态码依赖错误文案字符串匹配`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarError.ts`（新）、`CalendarTool.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/calendar/calendarHandlerErrors.test.ts`

## 目标

日历路由对非法 ID/不存在日程/非法状态按稳定错误码返回 400 或 404 及可读消息，不再返回 500，也移除对错误文案 `includes('不存在')` 的字符串匹配。

## 方案

- 新增 `CalendarError`（`code: 'INVALID_ID' | 'NOT_FOUND' | 'INVALID_STATUS'`）；
- `CalendarTool` 将 `resolveEventPath` 越界/非法 ID → `INVALID_ID`；`update/updateStatus/export` 文件或事件不存在 → `NOT_FOUND`；运行时非法状态 → `INVALID_STATUS`；
- `officeHandlers` 新增 `respondCalendarRouteError`：`CalendarError` 按 `NOT_FOUND` → 404、其余 → 400 返回 `{ code, message }`；未知异常仍 `handleError` + 500 兜底；应用于 `handleCalendarUpdate`、`handleCalendarDelete`、`handleCalendarExport`、`handleCalendarUpdateStatus`；
- 测试：`calendarHandlerErrors.test.ts` 覆盖 PUT 非法 ID 400 / 不存在 404、DELETE 非法 ID 400、export 不存在 404、status 不存在 404 / 非法状态 400。

## 实施结果（2026-12-27）

- 已修复；日历相关测试 4 文件 36 pass；office/app ESLint 0 error（既有 `any` warning）；相关文件 typecheck 无错误。
