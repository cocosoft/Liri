# 办公首页日历摘要筛选修复方案

- Issue: [#1078](https://github.com/cocosoft/Liri/issues/1078) `[bug] 办公首页日历摘要展示最早历史日程而非即将到来的最近日程`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/officeCalendarPreview.ts`（新）、`OfficePage.tsx`
- 测试：`client/src/components/views/office/__tests__/officeCalendarPreview.test.ts`

## 目标

办公首页摘要栏只展示尚未结束且非终态（completed/cancelled）的最近日程，按开始时间升序取最多 3 条；历史、已完成、已取消与非法时间事件不进入摘要。

## 方案

- 新增纯函数 `pickUpcomingCalendarEvents(events, nowMs = Date.now(), limit = 3)`：
  - 过滤 completed/cancelled；
  - 以 end（缺失/非法回退 start）`>= nowMs` 保留未结束事件；
  - 按 start 升序排序并 slice limit；
- `OfficePage.fetchOfficeStatus` 将 `getCalendarEvents()` 返回的全部事件交给该函数后再 `setCalendarEvents`；
- 测试 `officeCalendarPreview.test.ts`：
  - 混合历史/已完成/取消/即将/进行中事件 ⇒ 返回 `[ongoing, festival1, festival2]`；
  - `not-a-date` 事件被忽略；
  - 既有 OfficePage 布局测试保持通过。

## 实施结果（2026-12-27）

- 已修复；`officeCalendarPreview` / `OfficePage.drawer` 共 6 pass；client ESLint 0 error（仅既有 exhaustive-deps warning）；相关 typecheck 无错误。
