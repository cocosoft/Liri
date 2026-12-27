# 邮件状态缓存一致性修复方案

- Issue: [#314](https://github.com/cocosoft/Liri/issues/314) `[bug] 邮件状态接口账户数使用启动缓存，保存/删除配置后 /v1/mail/status 不更新`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailConfigService.ts`、`app/src/modules/mail/MailModule.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/mail/mailStatusFreshness.test.ts`

## 目标

1. `/v1/mail/status` 的 `accountCount` 实时反映磁盘上的邮箱配置（运行期保存/删除配置后立即变化）。
2. `EmailConfigService.load()` 在配置文件不存在或损坏时清空内存缓存，`getAccounts()` 不再返回旧账户。

## 方案

- `EmailConfigService.load()`：文件不存在与解析失败备份两条路径均 `this.config = null`。
- `MailModule` 新增 `async refreshCapabilities()`：若 `emailTool` 存在先 `await emailTool.configService.load()`（异常仅告警保留现状）再返回 `getCapabilities()`；`handleMailStatus` 改用该方法。
- 测试：`mailStatusFreshness.test.ts` 覆盖同实例 load→删文件/损坏→缓存为空；`handleMailStatus` 在写盘/删文件后 `accountCount` 0→1→0。

## 验收

- 运行期保存/删除邮箱配置后 `/v1/mail/status` 账户数正确变化；前端邮箱页状态与磁盘一致；
- 既有邮件测试、模块注册台账测试不回归；相关 typecheck / ESLint 通过。

## 实施结果（2026-12-27）

- 已按方案落地；测试 `mailStatusFreshness.test.ts` 3 pass，关联邮件/台账测试共 34 pass；接口状态与 EmailConfigService 缓存一致。
