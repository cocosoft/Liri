# 日历页挂载重复请求修复方案

- Issue: [#1036](https://github.com/cocosoft/Liri/issues/1036) `[bug] 日历页挂载时 refreshMerged 被两个 useEffect 重复调用，首屏重复请求`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeCalendarPage.tsx`
- 测试：`client/src/components/views/office/__tests__/OfficeCalendarPage.dragEdit.test.tsx`

## 目标

首次渲染只发出一次 `/v1/calendar/status` 与 `/v1/calendar/merged`；后续视图范围变化由视图 effect 正常刷新。

## 方案

- 初始化 effect（`[]`）移除重复的 `refreshMerged()`，只保留 `fetchCronTasks()` 及 abort 清理；
- 视图变化 effect（`[viewYear, viewMonth, weekOffset, viewMode]`）负责首次挂载与切换范围时的 `refreshMerged()`；
- 测试：竞态用例在首次挂载后断言 `getCalendarMerged` 调用次数为 1（修复前为 2）。

## 实施结果（2026-12-27）

- 已修复；与 #1031 竞态保护同提交验证，`OfficeCalendarPage.dragEdit.test.tsx` 8 pass；client ESLint 0 error。
