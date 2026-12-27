# 邮件页列表拉取错误处理修复方案

- Issue: [#321](https://github.com/cocosoft/Liri/issues/321) `[bug] 邮件页收件箱/已发送/搜索请求失败被静默吞掉并误显示为空列表`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeMailPage.tsx`、`client/src/i18n/locales/{zh,en}/workspace-office.ts`、测试 `client/src/components/views/office/__tests__/OfficeMailPage.status.test.tsx`

## 目标

收件箱 / 已发送 / 搜索请求失败时展示可读错误信息（优先后端 `error.message`，缺失回退 i18n 通用文案），不再静默清空列表误显示「暂无邮件」。

## 方案

- `fetchMailList()` 重构：统一 await 三种列表请求后，按响应 `ok === false` 设置 `error` 并返回；成功时清空旧错误并按当前模式写入列表；catch 分支同样设置错误；保留请求序号丢弃过期响应。
- i18n 同步 zh/en：`mailFetchError`（获取邮件失败 / Failed to fetch emails）。
- 测试：`OfficeMailPage.status.test.tsx` 增加失败响应展示后端 message 与无 message 回退文案两例。

## 实施结果（2026-12-27）

- 已修复；`OfficeMailPage.status.test.tsx` 5 pass，office 前端全量 48 文件 366 pass；client `tsc --noEmit` 与 ESLint 通过（仅既有依赖 warning）；i18n 检查 100%。
