# 自定义邮箱配置编辑回填修复方案

- Issue: [#454](https://github.com/cocosoft/Liri/issues/454) `[bug] 重新配置自定义邮箱时 SMTP/IMAP 主机端口未回填，保存被重置为 Gmail 默认导致连接失败`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/mail/api/mailApiService.ts`、`client/src/types/office.ts`、`client/src/components/views/office/OfficeMailPage.tsx`
- 测试：`app/tests/mail/mailApiService.test.ts`、`client/src/components/views/office/__tests__/OfficeMailPage.status.test.tsx`

## 目标

自定义邮箱再次编辑（如更新密码）时表单回填已有 SMTP/IMAP 主机与端口，保存请求携带原连接配置，不再回退 Gmail 默认导致连接测试失败；仍不泄露密码/token。

## 方案

- 后端 `SafeMailAccount` 增加可选 `smtpHost/smtpPort/imapHost/imapPort`；`readMailConfig()` 映射非敏感连接字段（仅存在时输出），密码等敏感字段继续脱敏；
- 前端 `MailConfigResponse` 同步可选字段；
- `OfficeMailPage.initMailPage()` 从 accounts[0] 回填 `smtpHost/smtpPort/imapHost/imapPort` 状态（端口转字符串）；删除配置时同步清空；
- 测试：
  - `mailApiService.test.ts`：readMailConfig 返回连接字段且序列化结果不含密码；
  - `OfficeMailPage.status.test.tsx`：custom 账户打开配置表单后主机/端口已回填，改密码保存携带原 host/port。

## 实施结果（2026-12-27）

- 已修复；邮件后端 5 文件 25 pass；office 前端全量 48 文件 371 pass；相关 ESLint 0 error（OfficeMailPage 既有依赖 warning）；client tsc 仅存在并行任务 `frontendLogsTab.test.tsx` 无关错误（本次文件无错误）。
