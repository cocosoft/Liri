# 邮件页已配置判定与配置失败提示修复方案

- Issue: [#82](https://github.com/cocosoft/Liri/issues/82) `[bug] 邮件页未按 accountCount 判断已配置，首次进入误显示已配置并吞掉配置失败原因`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeMailPage.tsx`、`OfficePage.tsx`、新增 `officeStatus.ts`、测试 `client/src/components/views/office/__tests__/officeStatus.test.ts`、`OfficeMailPage.test.tsx`

## 目标

1. 未配置邮箱账户（`accountCount = 0`）时正确判定为「未配置」：展示配置表单与提示，不触发无账户的收件箱/列表拉取。
2. 保存邮箱配置失败时展示后端返回的具体错误原因（如连接测试失败详情），仅在缺失时回退通用文案。

## 根因

- `GET /v1/mail/status` 在 mail 模块可调用时恒返回 200 + `{ status, accountCount, imapEnabled }`，是否已配置应看 `accountCount`；但两个页面只用 HTTP 层 `ok` 判定，导致 `accountCount=0` 仍被判为已配置。
- `OfficeMailPage.handleSaveConfig()` 对 `res.ok === false` 只设置通用 i18n 文案，忽略 `res.error.message`。

## 方案

### Task 1（TDD）：共享状态解析函数

- 新增 `client/src/components/views/office/officeStatus.ts`：
  - `mailAccountCountFromStatus(res: unknown): number`：`res.ok === true` 时读取嵌套 `data.data.accountCount`，返回非负整数（缺字段/非法/错误响应返回 0）；
  - `isMailConfiguredFromStatus(res: unknown): boolean`：`mailAccountCountFromStatus(res) > 0`。
- 单测 `officeStatus.test.ts` 覆盖：`accountCount=1`、`accountCount=0`、`ok:false`、`null`/`undefined`、畸形结构。

### Task 2（TDD）：两个页面接入

- `OfficeMailPage.initMailPage()`：`const configured = isMailConfiguredFromStatus(statusRes); setMailConfigured(configured);`，仅 configured 时再读取配置与列表。
- `OfficePage.fetchOfficeStatus()`：`const mailOk = isMailConfiguredFromStatus(mailEnvelope); setMailConfigured(mailOk);`，仅 `mailOk` 时 `getMailInbox(3)`。
- `OfficeMailPage.handleSaveConfig()`：失败时 `res.error?.message || t("office.mailConfigSaveError", "配置失败")`。
- 组件测试 `OfficeMailPage.test.tsx`：
  - `getMailStatus` 返回 `{ ok: true, data: { code: 200, message: 'ok', data: { status: 'ready', accountCount: 0 } } }` ⇒ 渲染配置表单（「邮箱配置」）与未配置提示，且 `getMailInbox` 未被调用；
  - `accountCount: 1` ⇒ 调用 `getMailInbox` 并展示已配置操作区；
  - 保存失败（`saveMailConfig` 返回 `{ ok: false, error: { code: 400, message: '连接测试失败：login refused' } }`）⇒ 页面展示该具体原因。

## 验收标准

- `accountCount=0` 时邮件页不再显示「已配置」且不发起收件箱请求；
- `accountCount>0` 时行为保持不变；
- 保存配置失败展示后端 `error.message`，缺失时回退通用文案；
- 新增测试与相关既有 office 前端测试通过，client typecheck 与 ESLint 通过。

## 明确不做

- 不改动后端 `/v1/mail/status` 返回结构；
- 不改动邮件页表单交互与收件箱列表逻辑。

## 实施结果（2026-12-27）

- 新增 `client/src/components/views/office/officeStatus.ts`：`mailAccountCountFromStatus` / `isMailConfiguredFromStatus`，仅 `ok === true` 且嵌套 `data.data.accountCount > 0` 才判定已配置。
- `OfficeMailPage` 与 `OfficePage` 统一改用该判定；`OfficePage` 始终同步 `mailConfigured`，仅已配置时拉取收件箱预览；`OfficeMailPage` 保存失败优先展示后端 `error.message`。
- 测试：新增 `officeStatus.test.ts`（3 pass）与 `OfficeMailPage.status.test.tsx`（3 pass）；office 前端全量 48 文件 362 pass；`client` `tsc --noEmit` 通过；ESLint 0 error（`OfficeMailPage` 仅既有 `initMailPage` 依赖 warning）。
- 关联 issue：#82（提交 `Fixes #82` 后关闭）。
