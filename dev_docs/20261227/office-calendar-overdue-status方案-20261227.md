# 日历弹窗 overdue 状态回显修复方案

- Issue: [#382](https://github.com/cocosoft/Liri/issues/382) `[bug] 编辑超时（overdue）日程时状态下拉缺少选项且回显为空`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/CalendarAddDialog.tsx`
- 测试：`client/src/components/views/office/__tests__/CalendarAddDialog.test.tsx`

## 目标

编辑 `status='overdue'` 的日程时，状态下拉正确回显「超时」选项，且可保持或改为其他合法状态。

## 方案

- `CalendarAddDialog` 状态下拉增加 `<option value="overdue">{t("office.calStatOverdue", "超时")}</option>`（复用既有 i18n key）。
- 状态下拉增加 `aria-label={t("office.calLabelStatus", "状态")}` 提升可访问性与测试定位。
- 测试：`CalendarAddDialog.test.tsx` 新增编辑 overdue 用例——回显 `overdue`、包含「超时」选项、直接保存保持 overdue、改为 completed 提交 completed。

## 实施结果（2026-12-27）

- 已修复；`CalendarAddDialog.test.tsx` 6 pass；office 前端全量 48 文件 369 pass；client `tsc --noEmit` 与 ESLint 通过。
