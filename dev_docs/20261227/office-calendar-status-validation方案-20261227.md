# 日历接口 status 枚举校验修复方案

- Issue: [#353](https://github.com/cocosoft/Liri/issues/353) `[bug] 日历新增/更新/批量状态接口缺少 status 枚举校验，非法值写盘后回退 pending`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/api/calendarApiService.ts`、`packages/office/src/office/calendar/CalendarTool.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/calendar/calendarApiService.test.ts`

## 目标

所有写入日程状态的入口（新增、PUT 更新、单状态、批量状态）均校验 `status ∈ EventStatus`，非法值返回 400 语义错误且不写盘；CalendarTool 运行时同样 fail-closed。

## 方案

- `calendarApiService` 提取 `isValidEventStatus` / `invalidStatusResult` 辅助：
  - `addCalendarEvent`：非法 status 返回 `{ ok:false, reason:'invalid-status', message }`；
  - `updateCalendarEvent`：返回 `UpdateCalendarEventResult`，非法 status 拒绝且不调用工具，合法返回 `{ ok:true }`；
  - `batchUpdateCalendarStatus`：非法 status 返回 `invalid-status` 且不调用 `batchUpdateStatus`；
  - `updateCalendarEventStatus` 复用统一校验。
- `handleCalendarUpdate` 根据 `outcome.ok` 返回 400 + 可读错误（与新增/批量接口对齐）。
- `CalendarTool.updateStatus` 增加运行时枚举守卫。
- 测试：`calendarApiService.test.ts` 补充 add/update/batch 非法 status 拒绝且不调用工具、合法 update status 透传。

## 实施结果（2026-12-27）

- 已修复；日历相关测试 4 文件 35 pass；office ESLint 0 error（既有 `any` warning）；相关文件 typecheck 无错误。
