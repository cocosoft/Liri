# 日历范围切换失败清空旧日程修复方案

- Issue: [#788](https://github.com/cocosoft/Liri/issues/788) `[bug] 日历切换时间范围加载失败时仍展示旧范围日程，月份标题与事件错位`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeCalendarPage.tsx`
- 测试：`client/src/components/views/office/__tests__/OfficeCalendarPage.dragEdit.test.tsx`

## 目标

切换月/周/年范围后聚合日历加载失败时，清空旧范围的 `mergedCalendar` / `calendarEvents`，避免新标题下显示旧日程；加载成功行为不变。

## 方案

- `refreshMerged()` 所有失败路径（status 失败、merged 失败、缺 envelope、catch）在 `setError(...)` 同时 `setMergedCalendar(null)` 与 `setCalendarEvents([])`；
- 测试：初始成功加载含事件 → mock 下一次 merged 失败 → 点击「下月」→ 断言错误横幅出现、store `mergedCalendar` 为 null、`calendarEvents` 为空、旧事件 DOM 消失。

## 实施结果（2026-12-27）

- 已修复；`OfficeCalendarPage.dragEdit.test.tsx` 6 pass；client ESLint 0 error（仅既有 exhaustive-deps warnings）。
