# 日历 date 深链视图导航修复方案

- Issue: [#811](https://github.com/cocosoft/Liri/issues/811) `[bug] 日历 date 深链只设置 selectedDate 不切换视图范围，跨月/跨周日程定位失败`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeCalendarPage.tsx`
- 测试：`client/src/components/views/office/__tests__/OfficeCalendarPage.dragEdit.test.tsx`

## 目标

访问 `/office?view=calendar&date=YYYY-MM-DD`（或旧路由重定向）时，除选中日期外把当前月/周/年视图切到该日期所在范围；非法 date 忽略；通知深链优先于会话上次视图恢复。

## 方案

- `date` effect 解析严格 `YYYY-MM-DD` 并校验日历日期合法：
  - 月视图：`setViewYear(year)` + `setViewMonth(month - 1)`；
  - 年视图：`setViewYear(year)`；
  - 周视图：以目标日期与当前日期的周一差计算 `weekOffset` 并设置；
- `useSessionContextSync` 的 `restore` 在 `searchParams` 含 `date` 时跳过视图覆盖，确保深链定位优先；
- 测试：mock `useSearchParams` 支持动态 query；新增 `date=下下月15日` 用例断言对应 `data-cal-date` 格出现（修复前不存在）；既有用例 beforeEach 重置 query。

## 实施结果（2026-12-27）

- 已修复；`OfficeCalendarPage.dragEdit.test.tsx` 7 pass；client ESLint 0 error（仅既有 exhaustive-deps warnings）。
