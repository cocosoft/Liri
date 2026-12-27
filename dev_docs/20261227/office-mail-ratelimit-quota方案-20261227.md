# 邮件发送限流配额释放修复方案

- Issue: [#694](https://github.com/cocosoft/Liri/issues/694) `[bug] EmailSender 前置校验失败不释放发送限流配额，10 次失败后正常发信被误限流`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailSender.ts`
- 测试：`app/tests/mail/mailSendPayload.test.ts`

## 目标

`EmailSender.send()` 在 `checkRateLimit()` 占位后，任何失败路径（账户选择/收件人校验/附件白名单/transport 配置/发送失败）都释放本次占位配额；前置校验原有 `MailError` 文案/错误码保持不变。

## 方案

- 将占位后的全部逻辑（前置校验 + 发送）纳入外层 `try/catch`，外层 `catch` 统一 `sendCountThisMinute--` 并原样重抛；
- 发送阶段（connect/sendMail）失败保留内层包装为 `MAIL_SEND_FAILED`，连接关闭 finally 保持；
- 导出 `resetEmailSendRateLimitForTests()`（模块级限流状态测试隔离）；
- 测试：`mailSendPayload.test.ts` 在 reset 后连续 10 次无账户 `send()` 失败，第 11 次仍应为「未配置邮箱账户」而非限流错误。

## 实施结果（2026-12-27）

- 已修复；`mailSendPayload` / `emailSenderSmtpStub` / `mailApiService` 共 23 pass；office ESLint 与相关文件 typecheck 无错误。
