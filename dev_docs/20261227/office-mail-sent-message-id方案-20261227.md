# 已发送邮件记录透传真实 messageId 修复方案

- Issue: [#583](https://github.com/cocosoft/Liri/issues/583) `[bug] 用户发送邮件后已发送记录丢失真实 SMTP messageId，落盘伪造时间戳 ID`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/api/mailApiService.ts`
- 测试：`app/tests/mail/mailApiService.test.ts`

## 目标

`sendMailFromApi` 发送成功后，`recordSentMail` 记录真实 SMTP `result.messageId`，不再由 `officeSentRecorder` 回退生成 `sent-<时间戳>`。

## 方案

- `MailApiDeps.recordSentMail` 入参类型扩展 `messageId?: string`；
- `sendMailFromApi` 记录时透传 `messageId: result.messageId`；
- 测试：`mailApiService.test.ts` 的成功发送用例断言 `recorded` 为 `{ to, subject, messageId: 'mid-1' }`。

## 实施结果（2026-12-27）

- 已修复；`mailApiService` / `mailSendPayload` / `mailStatusFreshness` 共 20 pass；office ESLint 与相关文件 typecheck 无错误。
