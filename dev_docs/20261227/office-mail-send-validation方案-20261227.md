# 邮件发送必填参数校验修复方案

- Issue: [#732](https://github.com/cocosoft/Liri/issues/732) `[bug] 发送邮件空数组收件人/纯空白主题正文校验被绕过，返回 500 而非 400`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/api/mailApiService.ts`
- 测试：`app/tests/mail/mailApiService.test.ts`

## 目标

`/v1/mail/send` 对收件人为空数组/全空白项、主题或正文为纯空白的请求统一返回 400 `missing-fields`，不再下沉为 `SEND_FAILED` 500；正常发送行为不变。

## 方案

- `sendMailFromApi` 入口归一化：
  - `to` 支持逗号分隔字符串或字符串数组，逐项 trim 并过滤空项，要求归一化后非空；
  - `subject` / `body` 缺失/null 视为空串，String 后 trim 校验非空；
- 校验通过后复用归一化后的 `toList`、原始 `subjectValue/bodyValue` 发送与记录；
- 测试：新增 4 组非法输入用例断言 `{ ok:false, reason:'missing-fields' }` 且不调用发送。

## 实施结果（2026-12-27）

- 已修复；`mailApiService` / `mailHandlerErrors` / `mailSendPayload` 共 24 pass；office ESLint 0 error；相关文件 typecheck 无错误。
