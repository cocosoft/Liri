# 日程通知跳转日期本地化修复方案

- Issue: [#777](https://github.com/cocosoft/Liri/issues/777) `[bug] 日程提醒通知跳转日期取 UTC slice，非 UTC 时区凌晨日程点击通知跳错日期`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ScheduleHook.ts`
- 测试：`app/tests/calendar/scheduleHookReminderGuard.test.ts`

## 目标

通知中心「查看日历」链接的 `date` 参数使用与日历页一致的本地日期（`YYYY-MM-DD`），不再直接截取 UTC ISO 前 10 位；非法开始时间回退原 slice。

## 方案

- `_pushCalendarNotice` 用 `new Date(event.start)` 的本地年月日拼接 `dateParam`，非法时间回退 `event.start.slice(0, 10)`；
- 测试：
  - `NoticeRecord` 记录 `link_to.id`；
  - 新增用例使用跨 UTC 日期边界的开始时间（`2027-01-15T00:30:00+14:00`），断言链接 `date` 等于本地格式化日期；
  - 既有通知用例补充 `linkId` 格式断言。

## 实施结果（2026-12-27）

- 已修复；`scheduleHookReminderGuard` 17 pass；office/app ESLint 与相关文件 typecheck 无错误。
