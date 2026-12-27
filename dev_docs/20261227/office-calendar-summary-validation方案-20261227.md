# 日程标题空白校验与 .ics 数据完整性修复方案

- Issue: [#796](https://github.com/cocosoft/Liri/issues/796) `[bug] 纯空白日程标题通过校验并写入 .ics，读回时事件被静默丢弃`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/CalendarError.ts`、`CalendarTool.ts`、`calendar/api/calendarApiService.ts`、`client/.../CalendarAddDialog.tsx`
- 测试：`CalendarTool.test.ts`、`calendarApiService.test.ts`、`CalendarAddDialog.test.tsx`

## 目标

禁止纯空白日程标题进入持久化：API/工具层校验失败返回明确的 400 语义；标题保存前 trim，避免 `.ics` 解析时因行 trim 出现空 SUMMARY 导致事件被丢弃；前端仅空白标题禁用保存。

## 方案

- `CalendarErrorCode` 增加 `INVALID_SUMMARY`（HTTP 层现有 CalendarError 映射自动 400）；
- `CalendarTool.add/update` 对标题 trim 后校验非空，失败抛 `CalendarError('INVALID_SUMMARY', '日程标题不能为空')`，并写回 trim 后的标题；
- `calendarApiService.addCalendarEvent` 对非字符串/空白 summary 返回 `missing-summary`；`updateCalendarEvent` 携带空白 summary 返回 `missing-summary`（更新类型扩展 reason），校验通过后透传 trim 标题；
- `CalendarAddDialog`：按钮 `disabled` 与 `handleSave` 使用 `summary.trim()`，提交 trim 后标题；
- 测试：
  - `CalendarTool.test.ts`：add/update 空白标题拒绝、首尾空格标题往返归一；
  - `calendarApiService.test.ts`：add/update 空白 summary 返回 missing-summary 且不调用工具；
  - `CalendarAddDialog.test.tsx`：仅空白标题保存按钮禁用且不调用 onSave。

## 实施结果（2026-12-27）

- 已修复；日历后端相关 3 文件 38 pass；`CalendarAddDialog.test.tsx` 9 pass；office/client ESLint 0 error；相关文件 typecheck 无错误。
