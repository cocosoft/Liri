# 自定义 SMTP 465 隐式 TLS 修复方案

- Issue: [#993](https://github.com/cocosoft/Liri/issues/993) `[bug] 自定义 SMTP 465 未启用隐式 TLS，EmailSender 恒传 secure=false 导致连接失败`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailSender.ts`
- 测试：`app/tests/mail/smtpTransportConfig.test.ts`

## 目标

`buildSmtpTransportConfig` 按端口启用隐式 TLS：`smtpPort=465` → `secure:true` 直连 TLS；`587`/缺省及其他端口仍 `secure:false` 走 STARTTLS。

## 方案

- 将 `EmailSender` 私有 `buildTransportConfig` 提取为导出纯函数 `buildSmtpTransportConfig(account)`：
  - 保留 fingerprint 校验、smtpHost 校验、OAuth2/password 认证逻辑与默认端口 587；
  - 新增 `secure: port === 465`；
- `EmailSender.send` 调用该函数；
- 测试 `smtpTransportConfig.test.ts`：465 端口 `secure:true` 且 auth login/pass 正确；587/缺省 `secure:false`、port 587；
- 既有 SMTP stub、发送参数和邮件 API 测试不回归。

## 实施结果（2026-12-27）

- 已修复；`smtpTransportConfig` / `emailSenderSmtpStub` / `mailSendPayload` / `mailApiService` 共 26 pass；office/app ESLint 与相关 typecheck 无错误。
