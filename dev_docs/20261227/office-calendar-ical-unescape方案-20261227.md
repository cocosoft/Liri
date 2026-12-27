# 日历 .ics 文本转义往返修复方案

- Issue: [#539](https://github.com/cocosoft/Liri/issues/539) `[bug] 日历 .ics 解析未反转义 SUMMARY/DESCRIPTION/LOCATION/TAGS，含逗号分号换行的日程读回被污染`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/calendar/ICalParser.ts`
- 测试：`packages/office/src/office/calendar/CalendarTool.test.ts`

## 目标

`.ics` 写入与读回文本字段保持原值：`SUMMARY/DESCRIPTION/LOCATION/TAGS` 中的逗号、分号、换行、反斜杠往返不被转义符污染；含逗号的标签可正确拆分。

## 方案

- `ICalParser` 新增 `unescapeText()`（与 `escapeText` 对称：`\\`→`\`、`\,`→`,`、`\;`→`;`、`\n`/`\N`→换行，未知转义保留）；
- `parse()` 对 SUMMARY/DESCRIPTION/LOCATION 应用反转义；`X-LIRI-TAGS` 通过 `splitUnescaped(text, ',')` 按未转义逗号拆分后逐项反转义；
- `export()` 的 `X-LIRI-TAGS` 改为逐项 `escapeText` 后用未转义逗号连接（避免 join 后整串转义导致分隔符无法识别）；
- 测试：`CalendarTool.test.ts` 新增含逗号/分号/换行/反斜杠的标题、描述、地点及含逗号标签的 add→list 往返用例。

## 实施结果（2026-12-27）

- 已修复；日历后端相关 7 文件 45 pass；office ESLint 0 error；相关文件 typecheck 无错误。
