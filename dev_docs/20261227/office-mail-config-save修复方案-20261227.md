# 邮箱配置保存链路修复方案

- Issue: [#72](https://github.com/cocosoft/Liri/issues/72) `[bug] 邮箱配置重复保存累积重复账户且 Outlook 默认服务器落为 Gmail`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/api/mailApiService.ts`、`app/tests/mail/mailApiService.test.ts`

## 目标

修复邮箱配置保存的两个缺陷：

1. 不带 `accountId` 保存时真正实现「清空后写入」的单账户覆盖语义：重复保存只保留最新账户，不再累积重复账户，避免发信默认选中旧账户/旧凭据。
2. `provider=outlook` 时默认保存 Office 365 SMTP/IMAP 主机，不再落入 Gmail 默认分支。

## 根因

1. `saveMailConfig` 无 `accountId` 路径通过 `emailTool.getAccounts()` 判断是否清空旧配置，但每次请求新建的 `EmailTool` 尚未 `load()`，`EmailConfigService.getAccounts()` 恒为 `[]`；随后 `config(account)` → `addAccount()` 会先 `load()` 旧文件再 `push`，导致账户累积。
2. 默认值条件 `if (body['provider'] === 'gmail' || !body['smtpHost'])` 把「未传 `smtpHost`」的 Outlook 也判入 Gmail 分支；前端仅 `custom` 提交主机字段，Outlook 永远命中错误分支。

## 方案

### Task 1（TDD）：单账户覆盖保存

- 无 `accountId` 路径改为：
  - `const config = await emailTool.configService.load();`
  - `config.accounts = [account];`
  - `await emailTool.configService.save(config);`
  - 返回 `{ ok: true, accountCount: config.accounts.length }`。
- 保留 `accountId` 路径的多账户 upsert 语义不变（按 id/user 匹配更新或追加）。
- 不再依赖 `getAccounts()` 判断清空，也不再有「先写空数组再追加」的中间状态。

### Task 2（TDD）：provider 默认值分支

- 按 `provider` 归一化后分支：
  - `gmail`：默认 `smtp.gmail.com` / 587、`imap.gmail.com` / 993；
  - `outlook`：默认 `smtp.office365.com` / 587、`outlook.office365.com` / 993；
  - `custom`：使用请求传入值（缺省保持历史兼容：缺失主机时回退 Gmail 默认值，端口回退 587/993）。
- 显式传入的 `smtpHost` / `smtpPort` / `imapHost` / `imapPort` 在对应 provider 下优先于默认值；
- 未传 `provider` 时维持默认 `gmail`。

### 测试

- 修改 `app/tests/mail/mailApiService.test.ts`：
  - 更新原有「clear then append」断言为新单账户覆盖语义；
  - 新增 Outlook 默认服务器断言（`smtp.office365.com` / `outlook.office365.com`）；
  - 新增真实 `EmailConfigService` + 临时 `LIRI_HOME` 集成用例：连续保存两次仅 1 个账户且为最新；
  - 保留 `accountId` 多账户 upsert、Gmail/Custom 默认值覆盖。

## 验收标准

- 连续两次保存（无 `accountId`）⇒ `email.json` 仅 1 个账户且为最新账户，`accountCount=1`；
- `provider=outlook` 且未传主机 ⇒ 保存 Office 365 主机，非 Gmail；
- 带 `accountId` 保存仍保留其它账户并按 id/user 更新；
- `mailApiService.test.ts` 全通过，office 包 typecheck 与 Office ESLint 通过。

## 明确不做

- 不实现 `EmailConfigService.validateKeyFingerprint`（当前无 `storedFingerprint` 字段与写入链路，另立事项评估）。
- 不调整前端邮箱表单交互与 `mailConfigured` 状态判定。

## 实施结果（2026-12-27）

- 已修复 `saveMailConfig`：无 `accountId` 路径改为 `load()` → `config.accounts = [account]` → `save()` 单账户覆盖；provider 默认值按 `gmail`/`outlook`/`custom` 明确分支，Outlook 默认 `smtp.office365.com` / `outlook.office365.com`，显式主机/端口优先。
- 测试：`app/tests/mail/mailApiService.test.ts` 12 pass（含真实 `EmailConfigService` 连续保存仅 1 账户集成用例）；关联邮件测试 9 pass；`app` `tsc --noEmit` 通过；`packages/office` 与测试文件 ESLint 0 error。
- 关联 issue：#72（提交 `Fixes #72` 后关闭）。
