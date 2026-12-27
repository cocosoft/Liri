# 日历列表 date-only 范围过滤修复方案

- Issue: [#973](https://github.com/cocosoft/Liri/issues/973) `[bug] 日历列表 date-only to 边界按字符串比较，当天事件全部被排除`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/api/calendarApiService.ts`
- 测试：`app/tests/calendar/calendarApiService.test.ts`

## 目标

`listCalendarEvents` 对 `YYYY-MM-DD` 边界按本地日解释（from 当日 00:00:00.000，to 当日 23:59:59.999），完整 ISO 按绝对时间；按数值毫秒比较事件 start/end，修复 date-only 查询返回空的问题。

## 方案

- 新增 `parseListBoundary(value, endOfDay)`：date-only 用本地年月日构造起止毫秒；其余用 `new Date(value).getTime()`；无效返回 null 并忽略；
- `listCalendarEvents` 使用 `start >= fromMs`、`end <= toMs` 数值过滤；
- 测试：现有 3 个事件中 `from:'2026-01-02', to:'2026-01-02'` 应返回 `['b']`（修复前 `[]`）；既有完整 ISO 范围、q 搜索与排序保持。

## 实施结果（2026-12-27）

- 已修复；`calendarApiService` / `calendarHandlerErrors` / `CalendarTool` 共 31 pass；office/app ESLint 与相关文件 typecheck 无错误。
