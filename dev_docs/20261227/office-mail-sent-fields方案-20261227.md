# 已发送邮件字段对齐修复方案

- Issue: [#923](https://github.com/cocosoft/Liri/issues/923) `[bug] 已发送邮件列表/详情不显示收件人与发送时间（to/sentAt 与 UI from/date 不匹配）`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/api/mailApiService.ts`、`client/src/components/views/office/OfficeMailPage.tsx`、`client/src/types/office.ts`
- 测试：`app/tests/mail/mailApiService.test.ts`、`client/src/components/views/office/__tests__/OfficeMailPage.status.test.tsx`

## 目标

已发送列表/详情正确显示收件人与发送时间；API 同时提供 `from = to`、`date = sentAt` 兼容字段，客户端优先使用 `to/sentAt` 并在已发送场景把详情标签显示为「收件人」。

## 方案

- `MailItem` 增加可选 `to?` / `sentAt?`；
- `mailApiService.listSentMails` 映射 `getSentMails()` 结果，补充 `from: entry.to`、`date: entry.sentAt`，保留原字段；
- `OfficeMailPage` 新增 `isSentList = activeTab === "sent" && !debouncedSearch`：
  - 列表次要信息展示 `to/sentAt`（缺省回退 `from/date`）；
  - 详情标签已发送显示「收件人」，内容展示 `to/sentAt`；
- 测试：
  - `mailApiService.test.ts` 断言已发送条目含 from/date 映射；
  - `OfficeMailPage.status.test.tsx` 使用真实 SentMailEntry 形状，断言收件人与发送时间显示、详情出现「收件人:」。

## 实施结果（2026-12-27）

- 已修复；`mailApiService` / `sentRecorder` 共 17 pass；`OfficeMailPage.status.test.tsx` 7 pass；office/client ESLint 0 error（仅既有 warning）；相关 typecheck 无错误。
