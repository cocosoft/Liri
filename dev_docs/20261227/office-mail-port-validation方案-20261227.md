# 邮件配置端口合法性校验修复方案

- Issue: [#1014](https://github.com/cocosoft/Liri/issues/1014) `[bug] 邮件配置端口校验接受小数/越界值（>65535）并原样保存，发信时才失败`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/api/mailApiService.ts`
- 测试：`app/tests/mail/mailApiService.test.ts`

## 目标

保存邮箱配置时，`smtpPort` / `imapPort` 仅接受 1–65535 的整数；小数、负数、超范围值回退 provider 默认端口（587/993），不再把非法端口写入配置。

## 方案

- `explicitPort` 校验由 `Number.isFinite(port) && port > 0` 改为 `Number.isInteger(port) && port >= 1 && port <= 65535`，否则 fallback；
- 测试：自定义账户 `smtpPort:70000` / `imapPort:587.5` 以及 `smtpPort:-1` / `imapPort:0` 保存后回退 587/993；既有合法端口（2525 等）与默认值测试保持。

## 实施结果（2026-12-27）

- 已修复；`mailApiService` / `mailHandlerErrors` / `smtpTransportConfig` 共 20 pass；office/app ESLint 与相关 typecheck 无错误。
