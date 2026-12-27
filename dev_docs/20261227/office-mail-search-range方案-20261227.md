# IMAP 搜索范围参数修复方案

- Issue: [#1136](https://github.com/cocosoft/Liri/issues/1136) `[bug] EmailReader.search 把 range 放入 imapflow search options（不支持），搜索未限定最近 limit*10 封`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailReader.ts`
- 测试：`app/tests/mail/emailReaderUidFetch.test.ts`

## 目标

`EmailReader.search` 将最近 `limit*10` 封的消息序列范围真正传给 imapflow：范围放入 `SearchObject.seq = "<start>:<end>"`，`options` 只保留 `{ uid: true }`。

## 方案

- 删除无效的 `options.range`，改为 `client.search({ text: query, seq: `${range.start}:${range.end}` }, { uid: true })`；
- 其余 `slice(-limit)` 与 UID 模式 fetch/fetchOne 逻辑不变；
- 测试：fake search 断言 `query` 为 `{ text:'hello', seq:'1:3' }`（mailbox.exists=3、limit=10），`options` 为 `{ uid: true }`；既有顺序/正文/logout 测试保持。

## 实施结果（2026-12-27）

- 已修复；`emailReaderUidFetch` / `mailApiService` / `mailHandlerErrors` 共 22 pass；office/app ESLint 0 error（仅既有 any warning）；相关 typecheck 无错误。
