# 邮箱凭据密钥指纹校验落地方案

- Issue: [#108](https://github.com/cocosoft/Liri/issues/108) `[enhancement] 落实邮箱凭据密钥指纹校验，密钥变更时提示重新配置`
- 日期：2026-12-27
- 关联文件：
  - `packages/office/src/office/email/crypto.ts`
  - `packages/office/src/office/mail/types.ts`
  - `packages/office/src/office/email/EmailConfigService.ts`
  - `packages/office/src/office/email/EmailSender.ts`
  - `packages/office/src/office/email/EmailReader.ts`
  - 测试：`packages/office/src/office/email/crypto.test.ts`、`app/tests/mail/emailConfigFingerprint.test.ts`、`app/tests/mail/emailSenderSmtpStub.test.ts`

## 目标

1. 加密凭据保存时记录当前密钥指纹；密钥变更后可被识别。
2. 密钥指纹不匹配时，`load()` 给出告警日志但不抛错（避免被误判成 JSON 损坏而备份/丢失配置，也保证仍可通过重新配置修复）；`EmailSender` / `EmailReader` 在认证前快速失败，返回可读的「密钥已变更，请重新配置邮箱账户」错误。
3. 无 `storedFingerprint` 的存量配置保持兼容，重新保存后自动补齐。

## 方案

### Task 1（TDD）：crypto 指纹与断言

- `crypto.ts` 新增导出：
  - `getEncryptionKeyFingerprint(): string`：当前 `getKey()` 的 sha256 hex 前 8 位；
  - `assertKeyFingerprint(account: { storedFingerprint?: string }): void`：无指纹直接放行；有指纹且与当前不一致时抛 `Error('MAIL_KEY_FINGERPRINT_MISMATCH: 邮箱凭据密钥已变更，请重新配置邮箱账户')`。
- `mail/types.ts`：`EmailAccount` 增加 `storedFingerprint?: string`。
- 测试 `crypto.test.ts`：指纹格式与确定性；切换 `LIRI_SECRET_KEY` 后指纹变化；`assertKeyFingerprint` 匹配放行 / 不匹配抛错 / 无指纹兼容。

### Task 2（TDD）：配置保存/加载

- `EmailConfigService.save(config)`：
  - 对带 `storedFingerprint` 的账户保留原指纹（避免账号 upsert 时把旧密钥密文误标为新指纹）；
  - 对缺少指纹且 `pass` 为密文格式的账户：尝试用当前密钥解密验证，成功则写入当前指纹；失败仅记录告警并保留无指纹（旧密钥遗留不误标）。
- `EmailConfigService.load()`：
  - JSON 解析/损坏备份逻辑保持；
  - 对存在 `storedFingerprint` 的账户调用 `validateKeyFingerprint()`，不匹配仅 `logger.warn('邮箱凭据密钥指纹不匹配，请重新配置邮箱账户', { provider })`，不抛错。
- 测试 `emailConfigFingerprint.test.ts`：
  - 真实 `EmailConfigService.save()` 后 `email.json` 中密文账户带当前指纹且等于 `getEncryptionKeyFingerprint()`；
  - 重新加载成功；
  - 无指纹旧配置可正常加载；
  - `LIRI_SECRET_KEY` 变更后 `load()` 不抛错且账户保留旧指纹，`assertKeyFingerprint(account)` 抛 `MAIL_KEY_FINGERPRINT_MISMATCH`。

### Task 3（TDD）：发信/读信快速失败

- `EmailSender.buildTransportConfig`：在构造成本/解密前调用 `assertKeyFingerprint(account)`；
- `EmailReader.buildImapConfig`：同上。
- 测试 `emailSenderSmtpStub.test.ts`：`storedFingerprint` 不匹配的账户调用 `sender.send()` 立即 reject 含 `MAIL_KEY_FINGERPRINT_MISMATCH` 的错误，且不向 SMTP 桩发送任何命令。

## 验收标准

- 密钥未变：保存/加载/发信/读信行为不变；
- 密钥变更：发信/读信报可读错误「请重新配置邮箱账户」，而不是底层 GCM 异常；
- 无指纹存量配置兼容，重新保存后补齐指纹；
- `CalendarTool` 等无关功能不回归；相关测试、app typecheck、office ESLint 通过。

## 明确不做

- 不改动 OAuth2 令牌存储方式（本方案只覆盖经 `crypto.ts` 加密的 `pass` 凭据与账户级指纹比对）。
- 不自动删除密钥变更后无法解密的旧账户配置（由用户重新配置或清除配置决定）。

## 实施结果（2026-12-27）

- `crypto.ts` 新增 `getEncryptionKeyFingerprint()` 与 `assertKeyFingerprint()`；`EmailAccount` 增加 `storedFingerprint?`。
- `EmailConfigService.save()` 仅为「无指纹且能用当前密钥解密成功」的密文凭据补写指纹（保留已有指纹，避免 upsert 误标）；`load()` 对带指纹账户做真实比对，不匹配仅告警不抛错。
- `EmailSender.buildTransportConfig` / `EmailReader.buildImapConfig` 在认证前调用 `assertKeyFingerprint`，密钥变更快速失败并提示重新配置。
- 测试：`crypto.test.ts` / `emailConfigFingerprint.test.ts` / `emailSenderSmtpStub.test.ts` / `mailApiService.test.ts` / `mailSendPayload.test.ts` 共 29 pass；office ESLint 0 error（既有 `any` warning）；app `tsc --noEmit` 在 office/mail 相关文件无错误（工作区存在并行任务导致的 `tests/memory` 类型错误，与本次改动无关）。
- 关联 issue：#108（提交 `Fixes #108` 后关闭）。
