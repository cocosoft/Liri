# 日历重复完成保留 completedAt 修复方案

- Issue: [#897](https://github.com/cocosoft/Liri/issues/897) `[bug] 重复标记完成/批量完成会覆盖日程 completedAt 完成时间戳`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarTool.ts`
- 测试：`packages/office/src/office/calendar/CalendarTool.test.ts`

## 目标

`updateStatus(id, completed)` 对已处于 completed 且有 `completedAt` 的事件保留原完成时间；首次完成或从其它状态重新完成才写入当前时间；非 completed 状态仍清空 `completedAt`。

## 方案

- `updateStatus` 写入 completedAt 改为：
  ```ts
  previousEvent.status === EventStatus.COMPLETED && previousEvent.completedAt
    ? previousEvent.completedAt
    : now;
  ```
  与 `update()` 的状态处理口径一致；
- 测试：
  - 首次 completed 写入 completedAt（持久化精确到秒）；
  - 延迟后再次 completed，completedAt 保持持久化后的原值；
  - pending 清空 completedAt，再次 completed 重新写入；
  - 既有 update/updateStatus 测试保持通过。

## 实施结果（2026-12-27）

- 已修复；`CalendarTool.test.ts` 16 pass；office ESLint 0 error（仅既有 any warning）；相关文件 typecheck 无错误。
