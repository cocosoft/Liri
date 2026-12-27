# 邮件路由错误码分类（CS02）修复方案

- Issue: [#610](https://github.com/cocosoft/Liri/issues/610) `[bug][mail] 邮件路由错误分类依赖 includes 字符串匹配，违反 CS02 且文案变更即失效`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/MailError.ts`、`email/EmailSender.ts`、`email/EmailReader.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/mail/mailSendPayload.test.ts`、`app/tests/mail/mailHandlerErrors.test.ts`

## 目标

邮件路由不再通过 `message.includes(...)` 分类错误：发送接口按 `MailError.code` 判定 400/500，收件箱未配置分支按 code 判定返回 200 空列表；错误文案保持不变兼容既有断言。

## 方案

- `MailErrorCode` 扩展 `NOT_CONFIGURED | AUTH_FAILED | SEND_FAILED`（保留 `INVALID_UID`）；
- `EmailSender` / `EmailReader` 的未配置账户、OAuth 缺少 token、发送/附件/限流等错误改为抛 `MailError` 对应 code，原 `MAIL_*` message 文案保持；
- `officeHandlers`：
  - `handleMailSend`：`err instanceof MailError && (AUTH_FAILED|NOT_CONFIGURED)` → 400，其余 500；
  - `handleMailInbox`：`err instanceof MailError && (NOT_CONFIGURED|AUTH_FAILED)` → 200 空收件箱，其余 500；
- 测试：
  - `mailSendPayload.test.ts`：`selectEmailAccount` 抛 `MailError` 且 code 为 `NOT_CONFIGURED` / `SEND_FAILED`；
  - `mailHandlerErrors.test.ts`：未配置账户（临时 `LIRI_HOME`）`handleMailInbox` 返回 200 `{ mails: [] }`；既有非法 uid 用例保持。

## 实施结果（2026-12-27）

- 已修复；邮件相关 5 文件 28 pass；office/app ESLint 与相关文件 typecheck 无错误。
