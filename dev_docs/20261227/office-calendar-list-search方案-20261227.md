# 日历列表搜索大小写/地点匹配修复方案

- Issue: [#1089](https://github.com/cocosoft/Liri/issues/1089) `[bug] 日历列表 q 过滤区分大小写且未匹配地点，与 calendar:list 搜索不一致`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/api/calendarApiService.ts`
- 测试：`app/tests/calendar/calendarApiService.test.ts`

## 目标

`listCalendarEvents` 的 `q` 搜索与 `CalendarTool.search` 保持同一口径：trim 后忽略大小写，匹配 summary/description/location。

## 方案

- `q` 归一化为 `(query.q || '').trim().toLowerCase()`；
- 过滤条件改为 `summary`、`description`、`location` 各自 `toLowerCase().includes(q)`；
- 测试：`Review Meeting` + `q:'review'`、`location:'Room A'` + `q:'ROOM'` 均命中；既有范围/排序/搜索测试保持。

## 实施结果（2026-12-27）

- 已修复；`calendarApiService` / `calendarHandlerErrors` 共 15 pass；office/app ESLint 与相关 typecheck 无错误。
