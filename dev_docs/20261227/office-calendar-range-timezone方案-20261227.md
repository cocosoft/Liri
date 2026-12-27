# 日历聚合查询范围时区边界修复方案

- Issue: [#500](https://github.com/cocosoft/Liri/issues/500) `[bug] 日历聚合将 YYYY-MM-DD 查询范围按 UTC 解析，非 UTC 时区首尾时段日程/Cron/AI 漏掉`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarMerger.ts`
- 测试：`app/tests/calendar/calendarMergerRangeTimezone.test.ts`

## 目标

`getMergedEvents({ start, end, timezone })` 中 `YYYY-MM-DD` 范围按请求时区本地 00:00 解析为 UTC 毫秒，手动日程、Cron 实例、AI 日程三源共用同一 `[start, end)` 边界；完整 ISO 仍按绝对时间解析。

## 方案

- 新增 `CalendarMerger.parseRangeBoundaryMs(value, timeZone)`：
  - 非 `YYYY-MM-DD` ⇒ `new Date(value).getTime()`；
  - date-only ⇒ 以 `Date.UTC(y,m-1,d)` 为初值，通过 `Intl.DateTimeFormat(..., { timeZone }).formatToParts` 求时区偏移并二次校正（兼容 DST）；非法时区回退 UTC 解析避免 500；
- `getMergedEvents` 统一计算 `rangeStartMs/rangeEndMs`，`filterCalendarByRange` / `expandCronJobs` / `buildAIScheduleEvents` 改为接收毫秒边界；
- 测试：新增 `calendarMergerRangeTimezone.test.ts`，Tokyo date-only 范围 `[2027-06-01, 2027-06-02)` 下验证：
  - 手动日程 2027-05-31T16:00Z（东京 06-01 01:00）被包含；
  - AI 日程展示东京 `2027-06-01 01:00`；
  - 每日 00:00 Cron 返回 `2027-06-01 00:00` 单次实例。

## 实施结果（2026-12-27）

- 已修复；日历后端相关 7 文件 43 pass；office ESLint 0 error（既有 `any` warning）；相关文件 typecheck 无错误。
