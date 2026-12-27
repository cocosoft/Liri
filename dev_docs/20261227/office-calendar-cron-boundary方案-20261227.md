# 日历聚合 Cron 区间边界修复方案

- Issue: [#470](https://github.com/cocosoft/Liri/issues/470) `[bug] 日历聚合展开 Cron 实例时漏掉查询范围起点的触发`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarMerger.ts`
- 测试：`app/tests/calendar/calendarMergerCronBoundary.test.ts`

## 目标

`getMergedEvents()` 展开 Cron 区间实例时保持 `[start, end)` 语义：范围起点恰好等于某次触发时包含该实例，结束时刻触发不包含。

## 方案

- `expandCronJobs()` 初始化游标由 `cursorMs = startMs` 改为 `startMs - 1`：`computeNextCronRunMs` 基于 `croner.nextRun` 返回严格晚于游标的下一次触发，前移 1ms 后起点触发可被命中，后续仍按 `nextMs + 1` 推进且结束条件 `nextMs >= endMs` 保持右开。
- 测试：新增 `calendarMergerCronBoundary.test.ts`（fake store/AI index）：
  - 每日 00:00 任务在 `start='2027-06-01'` 时返回 06-01 与 06-02 两次触发；
  - `end='2027-06-02'` 时仅返回 06-01（右开排除终点触发）。

## 实施结果（2026-12-27）

- 已修复；`calendarMergerCronBoundary` / `calendarMergerTimezone` / `calendarApiService` / `calendarHandlerErrors` / `scheduleHookReminderGuard` / `CalendarTool` 共 6 文件 42 pass；office ESLint 0 error（既有 `any` warning）；相关文件 typecheck 无错误。
