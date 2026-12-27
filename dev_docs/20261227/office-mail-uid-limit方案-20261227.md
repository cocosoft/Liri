# 邮件路由 uid/limit 参数校验修复方案

- Issue: [#596](https://github.com/cocosoft/Liri/issues/596) `[bug] 邮件接口非法 uid 返回 500 而非 400，limit 参数未校验直接传入 IMAP 查询`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/MailError.ts`（新）、`mail/api/mailApiService.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/mail/mailHandlerErrors.test.ts`

## 目标

非法邮件 uid 返回 400 + 可读错误（不再 500）；收件箱/搜索 limit 归一化为有限正整数，缺失/NaN/非正数回退默认 20。

## 方案

- 新增 `MailError`（`code: 'INVALID_UID'`）；`extractMailUid` 非法时抛 `MailError`；
- `officeHandlers` 新增 `respondMailRouteError`：`MailError` → 400 `{ code:400, message }`（不依赖文案匹配），其它异常 `handleError` + 500；应用于 `handleMailPatchRead` / `handleMailDelete`；
- `mailApiService` 新增 `normalizeMailLimit(limit, fallback=20)`（有限正数向下取整，否则回退 20）；`listMailInbox` / `searchMail` 使用归一化 limit；
- 测试：
  - 新增 `mailHandlerErrors.test.ts`：PATCH 非法 uid、DELETE uid<=0 均 400 +「无效的邮件 uid」；
  - `mailApiService.test.ts` 新增 limit 归一化用例（-5/NaN → 20，合法值保持）。

## 实施结果（2026-12-27）

- 已修复；邮件相关 5 文件 26 pass；office/app ESLint 与相关文件 typecheck 无错误。
