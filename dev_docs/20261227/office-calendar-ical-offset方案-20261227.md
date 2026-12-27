# iCal 带时区偏移时间规范化修复方案

- Issue: [#950](https://github.com/cocosoft/Liri/issues/950) `[bug] .ics 导出未将带时区偏移的时间规范化为 UTC，跨时区日程时间被写错`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ICalParser.ts`
- 测试：`packages/office/src/office/calendar/CalendarTool.test.ts`

## 目标

`.ics` 导出的所有日期时间统一为 UTC `YYYYMMDDTHHMMSSZ`，带 `+08:00`/`-05:00` 等偏移的输入按同一瞬间保存与读回；既有 Z 时间/本地浮动时间语义保持。

## 方案

- `formatICalDate(isoStr)` 先 `new Date(isoStr)`：有效时 `toISOString()` 后去除 `-`/`:` 与毫秒得到 `...Z`；无效时保留原有字符清理回退；
- 测试 `CalendarTool.test.ts`：
  - `'2026-07-20T09:00:00-05:00'` 添加后 `list()` 读回 `'2026-07-20T14:00:00Z'`，end 为 `'2026-07-20T15:00:00Z'`；
  - 既有 Z 时间、含特殊字符、提醒等往返测试全部保持。

## 实施结果（2026-12-27）

- 已修复；`CalendarTool` / `scheduleHookReminderGuard` / `calendarApiService` 共 42 pass；office ESLint 0 error；相关文件 typecheck 无错误。
