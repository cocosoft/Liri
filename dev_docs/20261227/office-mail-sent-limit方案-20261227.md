# 已发送邮件接口 limit 参数修复方案

- Issue: [#937](https://github.com/cocosoft/Liri/issues/937) `[bug] GET /v1/mail/sent 忽略 limit 参数，返回全部已发送记录`
- 日期：2026-12-27
- 关联文件：`app/src/modules/doc/api/officeHandlers.ts`、`app/src/modules/doc/api/calendarRouteId.ts`（拆出 helper 控制行数）、`packages/office/src/office/mail/api/mailApiService.ts`
- 测试：`app/tests/mail/mailHandlerErrors.test.ts`

## 目标

`GET /v1/mail/sent` 按 `limit` 截断返回（正整数，缺省/非法回退 20），与收件箱/搜索 limit 口径一致；服务端 `listSentMails` 支持可选 limit 截断，未传 limit 保持返回全部兼容既有调用。

## 方案

- `handleMailSent` 解析 URL 的 `limit`（`Number.parseInt`，有限正数取整，否则 20），调用 `listSentMails(undefined, limit)`；
- `listSentMails(deps, limit?)` 映射 from/date 后，若传入 limit 则用现有 `normalizeMailLimit` 截断；
- 将 `extractCalendarRouteId` 从 `officeHandlers.ts` 拆到 `calendarRouteId.ts`（行数从 2000 降至 1986，继续满足 R04-001 ≤2000 行）；
- 测试：临时 `LIRI_HOME` 写入 2 条 `sent.json`，`?limit=1` 返回最新 1 条（m1），`?limit=abc` 回退默认返回 2 条。

## 实施结果（2026-12-27）

- 已修复；邮件 handler/API/sentRecorder + 日历 handler 共 27 pass；office/app ESLint 与相关 typecheck 无错误；officeHandlers.ts 1986 行。
