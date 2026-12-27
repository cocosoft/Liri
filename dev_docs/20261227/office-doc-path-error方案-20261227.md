# 文档路径校验错误映射修复方案

- Issue: [#489](https://github.com/cocosoft/Liri/issues/489) `[bug] 文档重命名/删除/上传路径越界时返回 500 通用错误而非 400 可读提示`
- 日期：2026-12-27
- 关联文件：`packages/office/src/office/doc/DocError.ts`（新）、`doc/api/docApiService.ts`、`app/src/modules/doc/api/officeHandlers.ts`
- 测试：`app/tests/doc/docHandlerErrors.test.ts`

## 目标

重命名 / 删除 / 上传路径越界时返回 400 + 可读「非法路径」，不再落入 500 通用错误；未知异常保持 500 兜底。

## 方案

- 新增 `DocError`（`code: 'INVALID_PATH'`）；`resolveDocPathWithin` 改为抛 `DocError('INVALID_PATH', '非法路径')`；
- `officeHandlers` 新增 `respondDocRouteError`：`DocError` → 400 `{ code:400, message }`（不依赖文案匹配），其它异常 `handleError` + 500；应用于 `handleDocRename` / `handleDocDelete` / `handleDocUpload`；
- 测试：`docHandlerErrors.test.ts`（fake req/res，含 multipart 上传）验证 rename / delete / upload 路径越界均 400 + `非法路径`。

## 实施结果（2026-12-27）

- 已修复；`docHandlerErrors` / `docApiService` / `docLifecycleService` 共 3 文件 26 pass；office/app ESLint 与相关文件 typecheck 无错误。
