# 文档列表加载错误处理修复方案

- Issue: [#410](https://github.com/cocosoft/Liri/issues/410) `[bug] 文档状态接口失败时 listFiles 静默返回空数组，文件列表与预览选中被误清空`
- 日期：2026-12-27
- 关联文件：`client/src/services/officeApi.ts`
- 测试：`client/src/services/__tests__/officeApi.test.ts`、`client/src/stores/__tests__/officeStore.test.ts`

## 目标

`officeApi.listFiles()` 在 `/v1/doc/status` 请求失败时抛出可读错误（优先后端 message，缺失回退「获取文档列表失败」），让 `officeStore.refreshFileList()` 的 catch 保留旧文件列表、选中预览与缓存，不再误清空。

## 方案

- `officeApi.listFiles()`：`res.ok === false` 时 `throw new Error(res.error?.message || "获取文档列表失败")`；成功路径保持原解析。
- `refreshFileList()` 既有 catch 语义不变（依赖 listFiles 抛错）。
- 测试：
  - 新增 `officeApi.test.ts`：mock httpClient 验证 listFiles 失败抛后端 message / 回退文案、成功返回 documents；
  - `officeStore.test.ts` 新增 listFiles reject 时保留既有 fileList / selectedFile / previewCache 用例。

## 实施结果（2026-12-27）

- 已修复；officeApi/officeStore 相关 2 文件 11 pass；office 前端及 store 全量 49 文件 377 pass；client `tsc --noEmit`、ESLint 通过。
