# 日历路由 ID 提取统一修复方案

- Issue: [#853](https://github.com/cocosoft/Liri/issues/853) `[bug] 日历导出/状态更新路由仍直接切 req.url，query/尾斜杠污染 id 导致 400`
- 日期：2026-12-27
- 关联文件：`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/calendar/calendarHandlerErrors.test.ts`

## 目标

所有日历路由统一从 `URL.pathname` 提取事件 ID，忽略 query、去尾斜杠并按需剥离 `/status` 后缀，消除导出带 query/尾斜杠 400 与状态路由原始切分隐患。

## 方案

- 新增 `extractCalendarRouteId(req, prefix, suffix?)`：
  - `new URL(req.url!, http://${host}).pathname`；
  - `pathname.split(prefix)[1]` 取剩余段；
  - `replace(/\/+$/, '')` 去尾斜杠；
  - 可选剥离固定后缀（`/status`）；
- `handleCalendarUpdate` / `handleCalendarDelete` / `handleCalendarExport` / `handleCalendarUpdateStatus` 全部改用该 helper；
- 测试 `calendarHandlerErrors.test.ts`：
  - 临时 `LIRI_HOME` 创建日程；
  - `handleCalendarExport` 带 `?download=1` 与尾斜杠均 200 且响应以 `BEGIN:VCALENDAR` 开头；
  - `handleCalendarUpdateStatus` 带 `?foo=1` 可正常 200；
  - 既有非法 ID/不存在测试保持。

## 实施结果（2026-12-27）

- 已修复；日历 handler/API/提醒相关 3 文件 29 pass；app ESLint 通过；officeHandlers.ts 行数 2000（≤2000）；相关 typecheck 无错误。
