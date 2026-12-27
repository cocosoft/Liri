# imapflow bodyParts（Map<string,Buffer>）正文读取修复方案

- Issue: [#1109](https://github.com/cocosoft/Liri/issues/1109) `[bug] EmailReader 按对象索引读取 imapflow bodyParts（实际为 Map<string,Buffer>），正文永远失败回退主题`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/email/EmailReader.ts`
- 测试：`app/tests/mail/emailReaderUidFetch.test.ts`

## 目标

`fetchMailBodyText` 正确读取 imapflow 返回的 `Map<string, Buffer>` 正文 part（同时兼容普通对象/字符串），邮件摘要显示真实正文而非总回退主题。

## 方案

- 读取 `raw`：
  - `bodyParts instanceof Map` 时用 `bodyParts.get(part.path)`；
  - 普通对象时用下标读取（兼容旧 fake/版本）；
  - `Buffer.isBuffer(raw)` 转 utf8 字符串，`string` 直接使用，其它视为异常告警返回空；
- 测试 fake `fetchOne` 改为 imapflow 真实结构 `new Map([['1', Buffer.from('hello body')]])`，既有 search/inbox 断言 snippet 为 `hello body`（修复前回退主题 `邮件-42`）。

## 实施结果（2026-12-27）

- 已修复；`emailReaderUidFetch` / `mailApiService` / `mailHandlerErrors` 共 22 pass；office/app ESLint 0 error（仅既有 any warning）；相关 typecheck 无错误。
