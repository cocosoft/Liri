# 邮箱 IMAP 连接配置统一与 143 STARTTLS 修复方案

- Issue: [#357](https://github.com/cocosoft/Liri/issues/357) `[bug] 邮箱连通性测试忽略 IMAP 143 端口 STARTTLS 规则，自定义邮箱保存失败`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/imapConfig.ts`（新）、`EmailTool.ts`、`EmailReader.ts`
- 测试：`app/tests/mail/imapConfig.test.ts`

## 目标

`EmailTool.testConnection` 与 `EmailReader.buildImapConfig` 共用同一 IMAP 配置构造逻辑，143 端口走 STARTTLS（secure:false），993/缺省走 SSL，避免配置测试与真实读信行为漂移。

## 方案

- 新增 `imapConfig.ts` 导出 `buildImapClientConfig(account, pass?)`：
  - 端口缺省 993；143 ⇒ `secure:false`，其余 ⇒ `secure:true`；
  - `imapHost` 缺省由 `smtpHost.replace('smtp','imap')` 推导；
  - 传入 `pass` 优先（调用方解密后密码），否则使用 `account.pass`；
  - 返回带索引签名的 `ImapClientConfig`，兼容 ImapFlow 构造参数类型。
- `EmailReader.buildImapConfig`：`assertKeyFingerprint` 后委托共享函数，密码经 `resolvePlainPassword` 解析。
- `EmailTool.testConnection`：保留 `imapHost` 缺省 `'imap.gmail.com'` 回退，改用共享函数并解析密码。
- 测试：`imapConfig.test.ts` 覆盖 143/993/缺省端口、smtpHost 推导、pass 覆盖。

## 实施结果（2026-12-27）

- 已修复；`imapConfig` 及关联邮件测试 5 文件 25 pass；office ESLint 0 error（既有 `any` warning）；相关文件 typecheck 无错误。
