# 聚合日历手动日程源降级修复方案

- Issue: [#868](https://github.com/cocosoft/Liri/issues/868) `[bug] 聚合日历手动日程源加载失败直接 500，未按单源降级契约返回 Cron/AI 部分数据`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/api/calendarApiService.ts`
- 测试：`app/tests/calendar/calendarApiService.test.ts`

## 目标

`CalendarTool.list()` 失败时仍返回 Cron/AI 的聚合结果，并在 `errors[]` 前置 `{ source:'calendar', code:'CALENDAR_LOAD_ERROR', message:'手动日程数据加载失败，请稍后重试' }`；merger 连接关闭与其它错误路径行为不变。

## 方案

- `calendarApiService` 新增 logger；
- `getMergedCalendarEvents` 用 try/catch 包裹 `cal.list()`：失败记录 warn，`events=[]` 且记录 `calendarLoadError` 后继续创建/初始化 merger；
- merger 正常返回后，若结果含 `errors` 数组则将 calendar 错误 `unshift` 到最前；不含 errors 的返回（如测试 fake）保持原样；
- 测试 `calendarApiService.test.ts`：fake tool `list()` 抛错 + fake merger 返回 `errors:[ai 错误]` ⇒ 断言 merger 收到 `events=[]` 且结果 errors 为 `[calendar... , ai...]`（修复前整体 reject）。

## 实施结果（2026-12-27）

- 已修复；`calendarApiService` / `calendarHandlerErrors` / `calendarMergerRangeTimezone` 共 14 pass；office/app ESLint 与相关文件 typecheck 无错误。
