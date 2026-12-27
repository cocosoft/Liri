# 已发送记录 sent.json 损坏校验与备份修复方案

- Issue: [#829](https://github.com/cocosoft/Liri/issues/829) `[bug] 已发送记录 sent.json 损坏/非数组未校验，接口返回非数组并静默覆盖丢失历史`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/doc/officeSentRecorder.ts`
- 测试：`app/tests/mail/sentRecorder.test.ts`

## 目标

`sent.json` 损坏或内容非数组时：`getSentMails()` 返回合法数组（空或过滤非法条目），不再把非数组透传给接口/前端；`recordSentMail()` 覆盖前先备份损坏文件，避免历史记录静默丢失。

## 方案

- 新增 `isValidSentMailEntry()`：校验 messageId（非空字符串）/to/subject/sentAt 字符串；
- 新增 `readSentList(filePath)`：JSON 解析失败或非数组返回 `{ entries: [], corrupt: true }`，数组则过滤非法条目；
- `recordSentMail`：读取时若 `corrupt` 先 `copyFileSync` 备份为 `sent.json.corrupt-<timestamp>.bak`（失败忽略），再基于合法记录写入新条目；
- `getSentMails` 返回 `readSentList().entries`；
- 测试 `sentRecorder.test.ts`（临时 `LIRI_HOME`）：非数组/损坏 JSON 返回 []；损坏文件写入前生成 `.bak` 且新记录可读；数组内非法条目被过滤。

## 实施结果（2026-12-27）

- 已修复；`sentRecorder` / `mailApiService` 共 17 pass；office/app ESLint 与相关文件 typecheck 无错误。
