# 文档导出错误映射去字符串匹配修复方案

- Issue: [#768](https://github.com/cocosoft/Liri/issues/768) `[bug][doc] 导出错误映射用正则匹配错误文案且漏登记 RENDER_ENCRYPTED，误判密码保护`
- 日期：2026-12-27
- 关联文件：`app/src/modules/doc/api/docExportErrorMapping.ts`（新）、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/doc/docExportErrorMapping.test.ts`

## 目标

文档导出失败映射仅依据结构化 `code`（CS02）：`RENDER_ENCRYPTED` → 422 `password_protected`；普通 `RENDER_FAILED` 即使文案含「加密/未加密」也不误判为密码保护；既有 code 映射保持。

## 方案

- 新增 app 层纯映射模块 `docExportErrorMapping.ts`：`mapDocExportFailureToHttp({ code, message })` 查表映射，登记 `RENDER_ENCRYPTED`，未知 code 回退 500 `export_failed`；
- `handleDocExportOrPrint` 删除 `passwordProtected` 文案正则与内联 mapping，改用该函数（同时减少 handler 行数至 1981 < 2000）；
- 测试 `docExportErrorMapping.test.ts`：
  - `RENDER_ENCRYPTED` 任意文案 → 422 password_protected；
  - `RENDER_FAILED` 文案含「未加密」→ 500 export_failed；
  - 既有 9 类错误码映射与未知 code 回退保持。

## 实施结果（2026-12-27）

- 已修复；`docExportErrorMapping` 3 pass；app ESLint 通过；相关 typecheck 无错误。
