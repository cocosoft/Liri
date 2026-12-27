# 日历聚合时区展示修复方案

- Issue: [#344](https://github.com/cocosoft/Liri/issues/344) `[bug] 日历聚合 Cron/AI 日程按服务器本地时区格式化，忽略用户时区参数`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarMerger.ts`
- 测试：`app/tests/calendar/calendarMergerTimezone.test.ts`

## 目标

`getMergedEvents()` 返回的 Cron 实例与 AI 日程 `date`/`time` 必须按请求 `timezone` 格式化（YYYY-MM-DD / HH:mm），不再依赖服务器进程本地时区。

## 方案

- `CalendarMerger` 新增 `zonedParts` 辅助，`formatDate/formatTime` 接收 `timeZone` 参数并使用 `Intl.DateTimeFormat(..., { timeZone, hourCycle: 'h23' }).formatToParts` 格式化。
- `expandCronJobs`：Cron 触发时间计算保持 `job.schedule.tz ?? timezone`，展示统一按请求 `timezone` 格式化。
- `buildAIScheduleEvents`：新增 `timezone` 参数并透传，AI 日程的开始时间按请求时区格式化。
- 测试：新增 `calendarMergerTimezone.test.ts`，使用 fake `CronJobStorePort` / `AIScheduleIndex` 验证：
  - Cron `0 9 * * *` 在 `Asia/Tokyo` 与 `America/Los_Angeles` 均显示 `09:00` 且日期正确；
  - 同一 AI 日程在 Tokyo 显示 `2027-06-02 01:00`、在 LA 显示 `2027-06-01 09:00`；
  - 带 `schedule.tz=America/Los_Angeles` 的 Cron 任务在用户时区 `Asia/Tokyo` 下显示 `2027-06-02 01:00`。

## 实施结果（2026-12-27）

- 已修复；`calendarMergerTimezone` 3 pass，日历后端相关测试合计 35 pass；office ESLint 0 error（既有 `any` warning）；相关文件 typecheck 无错误。
