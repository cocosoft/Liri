# IMAP 搜索/正文拉取 UID 语义修复方案

- Issue: [#717](https://github.com/cocosoft/Liri/issues/717) `[bug] IMAP 搜索/正文拉取未以 UID 模式调用 fetch/fetchOne，UID 空洞时读错邮件`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailReader.ts`
- 测试：`app/tests/mail/emailReaderUidFetch.test.ts`

## 目标

imapflow 的 `fetch(range, query, options?)` / `fetchOne(seq, query, options?)` 中，只有第三参数 `options.uid = true` 才按 UID 操作（`query.uid` 仅控制响应包含 UID）。修复搜索 UID 列表 fetch 与正文 fetchOne 的 UID 模式；收件箱仍按序列号范围取最近 N 封。

## 方案

- `fetchMailBodyText`：`fetchOne(uid, { bodyParts: [part.path] }, { uid: true })`；
- `search`：`client.fetch(capped, { envelope: true, bodyStructure: true, source: false }, { uid: true })`；
- `EmailReader` 构造函数增加可选 `imapFlowLoader`（默认仍动态 import），供单测注入 fake ImapFlow；
- 测试 `emailReaderUidFetch.test.ts`：
  - fake ImapFlow 断言 search 以 `options { uid: true }` fetch UID 列表并拉回正确正文；fetchOne 带 `{ uid: true }`；
  - inbox 仍以 `{ start, end }` 序列号范围 fetch（无 uid options），正文 fetchOne 带 `{ uid: true }`。

## 实施结果（2026-12-27）

- 已修复；`emailReaderUidFetch` / `mailApiService` / `mailSendPayload` 共 22 pass；office ESLint 0 error（仅既有 any warning）；相关文件 typecheck 无错误。
