# 邮件页配置读取失败错误提示修复方案

- Issue: [#1144](https://github.com/cocosoft/Liri/issues/1144) `[bug] 邮件页读取邮箱配置 ok:false 被静默忽略，配置表单空白且无错误提示`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeMailPage.tsx`、i18n zh/en `workspace-office.ts`
- 测试：`client/src/components/views/office/__tests__/OfficeMailPage.status.test.tsx`

## 目标

`getMailConfig()` 返回 `ok:false` 时展示后端错误（缺省回退「读取邮箱配置失败」），且不中断邮件列表加载；配置表单空白不再静默。

## 方案

- `initMailPage` 检查 `configRes.ok === false`，记录 `configLoadError`；
- `fetchMailList` 返回 `Promise<boolean>`（成功 true，失败/过期 false）；
- `initMailPage` 等待列表加载：列表成功时若有配置读取错误则 `setError(configLoadError)`（避免被列表成功的 `setError(null)` 覆盖）；列表失败则保留列表错误；
- 新增 zh/en i18n key `office.mailConfigLoadError`；
- 测试：status accountCount=1 + getMailConfig ok:false message「读取配置失败」⇒ 展示该错误且 `getMailInbox` 仍被调用。

## 实施结果（2026-12-27）

- 已修复；`OfficeMailPage.status.test.tsx` 8 pass；client ESLint 0 error（仅既有 exhaustive-deps warning）；i18n check 100% 覆盖；相关 typecheck 无错误。
