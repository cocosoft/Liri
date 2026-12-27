# 文档重命名冲突校验修复方案

- Issue: [#372](https://github.com/cocosoft/Liri/issues/372) `[bug] 文档重命名为已存在文件名时静默覆盖目标文件`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/doc/api/docApiService.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/doc/docApiService.test.ts`

## 目标

将 output 目录内文档重命名为已存在的其他文件名时拒绝操作并返回冲突错误，保留源文件与目标文件原内容；同名/仅大小写变化（Windows）重命名保持成功。

## 方案

- `RenameDocResult` 增加 `already-exists` reason；
- `renameDocument()` 在源文件存在后检查目标：`!sameTarget && fs.existsSync(dest)` ⇒ 返回 `{ ok:false, reason:'already-exists', message:'目标文件名已存在' }`，不执行 `renameSync`；
- Windows 上按小写比较 `src/dest`，仅大小写变化视为同一目标（避免误报冲突）；
- `handleDocRename` 将 `already-exists` 映射为 HTTP 409（`conflict`），响应保留可读 `message`；
- 测试：`docApiService.test.ts` 新增用例——上传 a/b，rename a→b 返回 `already-exists` 且双方内容不变；同名 rename 返回 `{ ok:true }`。

## 实施结果（2026-12-27）

- 已修复；`docApiService.test.ts` / `docLifecycleService.test.ts` 共 23 pass；office ESLint 0 error；相关文件 typecheck 无错误。
