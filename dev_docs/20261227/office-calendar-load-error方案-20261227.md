# 日历页聚合加载错误处理修复方案

- Issue: [#368](https://github.com/cocosoft/Liri/issues/368) `[bug] 日历页聚合数据加载失败被静默吞掉，界面无错误提示`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/office/OfficeCalendarPage.tsx`、`client/src/i18n/locales/{zh,en}/workspace-office.ts`
- 测试：`client/src/components/views/office/__tests__/OfficeCalendarPage.dragEdit.test.tsx`

## 目标

`refreshMerged()` 在状态接口 / 聚合接口失败或抛错时展示可读错误（优先后端 `error.message`，缺失回退 i18n `calLoadError`），成功后清除旧错误，不再静默显示空白/旧日历。

## 方案

- `refreshMerged()`：
  - 显式处理 `getCalendarStatus` 与 `getCalendarMerged` 的 `{ ok:false, error }` 响应（httpClient 不抛错），设置 `error` 并返回；
  - 响应成功但缺少 `data.data` 时按加载失败处理；
  - 成功写入数据后 `setError(null)`；
  - catch 分支上报 `handleClientError` 并设置 `calLoadError`。
- i18n 同步 zh/en：`calLoadError`（加载日历失败 / Failed to load calendar）。
- 测试：`OfficeCalendarPage.dragEdit.test.tsx` 增加两例：后端错误 message 展示、无 message 回退文案。

## 实施结果（2026-12-27）

- 已修复；`OfficeCalendarPage.dragEdit.test.tsx` 5 pass；office 前端全量 48 文件 368 pass；client `tsc --noEmit` 通过；ESLint 0 error（既有依赖 warning）；i18n 检查 100%。
