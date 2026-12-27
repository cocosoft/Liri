# 邮箱连接测试 IMAP 主机推导一致性修复方案

- Issue: [#753](https://github.com/cocosoft/Liri/issues/753) `[bug] EmailTool.testConnection 缺省 IMAP 主机硬编码 imap.gmail.com，忽略从 smtpHost 推导`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailTool.ts`
- 测试：`app/tests/mail/emailToolTestConnection.test.ts`

## 目标

`EmailTool.testConnection` 与 `EmailReader` 使用同一套 `buildImapClientConfig` 主机推导规则：`imapHost` 为空/缺省时由 `smtpHost` 推导（`smtp`→`imap`），显式 `imapHost` 优先；仅两者都缺失时回退 `imap.gmail.com`；143 STARTTLS、其余 SSL 规则不变。

## 方案

- `EmailTool.testConnection` 不再将空 `imapHost` 直接替换为 `imap.gmail.com`，先传原始 `imapHost/smtpHost/imapPort/user/pass` 给 `buildImapClientConfig`，仅最终 `host` 为空时回退默认；
- `EmailTool` 构造增加可选 `imapFlowLoader`（默认动态 import imapflow）供测试注入 fake；
- 测试 `emailToolTestConnection.test.ts`：
  - `imapHost:''` + `smtpHost:'smtp.example.com'` + `imapPort:143` ⇒ host 推导为 `imap.example.com`、secure=false、明文密码透传；
  - 显式 `imapHost:'imap.custom.com'` 优先于推导且 secure=true。

## 实施结果（2026-12-27）

- 已修复；`emailToolTestConnection` / `imapConfig` / `mailApiService` / `mailHandlerErrors` 共 22 pass；office ESLint 0 error；相关文件 typecheck 无错误。
