# IMAP 标记已读/删除会话正常登出修复方案

- Issue: [#814](https://github.com/cocosoft/Liri/issues/814) `[bug] EmailReader 标记已读/删除邮件未 logout 直接 close，IMAP 会话未正常登出`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailReader.ts`
- 测试：`app/tests/mail/emailReaderUidFetch.test.ts`

## 目标

`markRead` / `deleteMessage` 结束前先发送 IMAP LOGOUT，再关闭底层连接；logout 失败（如 connect 失败/已断开）不覆盖主流程结果。

## 方案

- `markRead` 与 `deleteMessage` 的 `finally`：先 `await client.logout()`（try/catch 忽略），再 `client.close()`；
- 测试扩展 fake ImapFlow 记录 `events`：
  - `markRead(42, true)` 后实例事件序列为 `['logout', 'close']`；
  - `deleteMessage(43)` 后实例事件序列为 `['logout', 'close']`；
  - 既有 search/inbox 用例保持通过。

## 实施结果（2026-12-27）

- 已修复；`emailReaderUidFetch` / `emailToolTestConnection` / `mailApiService` 共 19 pass；office ESLint 0 error（仅既有 any warning）；相关 typecheck 无错误。
