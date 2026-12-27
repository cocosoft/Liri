# 收件箱/搜索结果最新在前排序修复方案

- Issue: [#1058](https://github.com/cocosoft/Liri/issues/1058) `[bug] 收件箱/搜索结果按升序返回，最新邮件排在最底部（与已发送相反）`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailReader.ts`
- 测试：`app/tests/mail/emailReaderUidFetch.test.ts`

## 目标

`EmailReader.inbox()` 与 `search()` 返回的邮件列表统一为最新在前，与已发送列表（`unshift` 写入）及前端直接顺序渲染保持一致。

## 方案

- `inbox()` / `search()` 在 `client.fetch` 升序收集消息后、返回前执行 `messages.reverse()`；
- 测试扩展 fake ImapFlow 支持多条消息/多个搜索 UID：
  - `fetchUids=[10,11]` ⇒ `inbox()` 返回 UID 顺序 `[11,10]`；
  - `searchUids=[20,21]` ⇒ `search()` 返回 UID 顺序 `[21,20]`；
  - 既有 UID 模式、logout/close、正文拉取测试保持。

## 实施结果（2026-12-27）

- 已修复；`emailReaderUidFetch` / `emailToolTestConnection` / `mailApiService` / `mailHandlerErrors` 共 24 pass；office/app ESLint 0 error（仅既有 any warning）；相关 typecheck 无错误。
