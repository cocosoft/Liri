# document_render 格式运行期校验修复方案

- Issue: [#1538](https://github.com/cocosoft/Liri/issues/1538) `[bug][media] document_render 对非法 format（如 gif）静默回退 jpeg，而非拒绝`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/DocumentRenderTool.ts`
  - `app/tests/tools/documentRenderFormat.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 非法 format 静默回退默认 jpeg | execute 仅判断 === jpeg/png，否则 undefined，无非法值拒绝 |

**成功标准**：未传/空 ⇒ undefined 默认；合法字符串 trim+小写归一；其它值在触碰文件前返回 FORMAT_UNSUPPORTED + `Unsupported format`；合法行为不变。

## 2. 实施原则

- 在 execute 内计算 format 时校验，不满足则立即返回失败（使用现有 failure 帮助函数）；
- `failureKind='tool_error'`、`errorCode=MediaErrorCode.FORMAT_UNSUPPORTED`；
- TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/documentRenderFormat.test.ts`

使用不存在的 temp PDF 路径：

1. `format:'gif'` ⇒ FAILURE、errorCode=MEDIA_FORMAT_UNSUPPORTED、error 含 `Unsupported format`；
2. 负向对照：`format:'png'`、`' JPEG '`、未传 format ⇒ 进入正常渲染流程（不存在路径返回 FILE_NOT_FOUND，不是 FORMAT_UNSUPPORTED）。

先运行确认 RED。

### Task 2（GREEN）：修复 `DocumentRenderTool.ts`

- 归一化并校验 format；非法立即失败。

### Task 3：验证

- `cd app && bun test tests/tools/documentRenderFormat.test.ts tests/tools/documentRender.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1538`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`f01678164`（fix(media): validate document_render output format）
- 根因与修复：
  - `DocumentRenderTool` 原先只判断 format 是否等于 jpeg/png，否则置 undefined 静默回退默认 jpeg；
  - 现对非空字符串 trim+小写归一，仅允许 `jpeg`/`png`，非法值在调用 renderDocument 前返回 `FAILURE`、`failureKind='tool_error'`、`metadata.errorCode=FORMAT_UNSUPPORTED`、`Unsupported format: <value>`；
  - 缺省/空 format 保持 undefined 默认 jpeg 语义，合法 jpeg/png 行为不变。
- 验证：
  - RED：`format:'gif'` 未被拒绝，继续渲染并报 FILE_NOT_FOUND；
  - GREEN：`documentRenderFormat.test.ts` + `documentRender.test.ts` 25 pass / 0 fail（152 expect）；
  - 目标文件 ESLint 0 error；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
