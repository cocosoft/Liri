# 日程弹窗开始时间为空校验反馈修复方案

- Issue: [#571](https://github.com/cocosoft/Liri/issues/571) `[bug] 日程弹窗清空开始时间后保存按钮仍可点击但静默无反馈`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/CalendarAddDialog.tsx`
- 测试：`client/src/components/views/office/__tests__/CalendarAddDialog.test.tsx`

## 目标

开始时间为空时点击保存不再静默返回，而是在弹窗内提示「请输入有效的时间」且不调用 `onSave`；填入有效开始时间后可正常保存。

## 方案

- `handleSave()` 先校验标题；`start` 为空时 `setFormError(t("office.calInvalidTime", "请输入有效的时间"))` 并返回；
- 其余时间非法/end<start 校验保持不变；
- 测试：新增填标题后清空开始时间点击保存 ⇒ 展示错误提示且 `onSave` 未调用。

## 实施结果（2026-12-27）

- 已修复；`CalendarAddDialog.test.tsx` 8 pass；相关 ESLint 通过。
