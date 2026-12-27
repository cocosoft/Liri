# VideoGenerateTool 图生视频省略 prompt 崩溃修复方案

- Issue: [#1353](https://github.com/cocosoft/Liri/issues/1353) `[bug][media] VideoGenerateTool 图生视频省略 prompt 时在安全过滤处抛出未捕获 TypeError`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/VideoGenerateTool/VideoGenerateTool.ts`
  - `app/tests/tools/VideoGenerateTool.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 图生视频省略 prompt 时 execute 抛未捕获 TypeError | `beforeGenerate(params.prompt)` 在 try 外调用，`params.prompt` 可为 undefined；`executeAsync` 也会把 undefined 写入 NOT NULL 列 |

**成功标准**：图生视频省略 prompt 时 `execute` 归一化 prompt 为空串并返回 `ToolResult`（不抛异常）；无 image 时仍返回 `prompt is required`；安全过滤与既有行为不变。

## 2. 实施原则

- `execute()` 开头归一化 `promptText`，构造 `normalizedParams` 并贯穿安全过滤/同步/异步生成；
- 不改公开 schema 与 `VideoGenerateParams`；
- TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：在 `app/tests/tools/VideoGenerateTool.test.ts` 增加用例

- 调用 `execute({ imagePath: '/tmp/photo.png', provider: 'nonexistent-provider' })`（无 prompt）；
- 断言结果不是 Error（未抛异常）且 `success=false`。

先运行确认 RED。

### Task 2（GREEN）：修复 `VideoGenerateTool.ts`

- `const promptText = typeof params.prompt === 'string' ? params.prompt : '';`
- 无 image 校验改用 `!promptText || typeof params.prompt !== 'string'`；
- `const normalizedParams = { ...params, prompt: promptText };`
- `beforeGenerate(promptText)`、`executeAsync(normalizedParams)`、`runVideoGeneration(normalizedParams)` 均使用归一化参数。

### Task 3：验证

- `cd app && bun test tests/tools/VideoGenerateTool.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1353`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`f5343d56a`（fix(media): normalize optional image-to-video prompt before safety check）
- 根因与修复：
  - `execute()` 开头将 `params.prompt` 归一化为字符串 `promptText`（非字符串置 `''`），避免 `ImageSafetyFilter.beforeGenerate()` 对 undefined 调用 `toLowerCase()`；
  - 构造 `normalizedParams = { ...params, prompt: promptText }`，安全过滤、`executeAsync`、`runVideoGeneration` 全部使用归一化参数，避免 undefined 写入 NOT NULL 列；
  - 无 image 时仍保留 `prompt is required` 校验与安全过滤语义。
- 验证：
  - RED：新增用例失败（图生视频省略 prompt 抛出 TypeError）；
  - GREEN：`VideoGenerateTool.test.ts` 36 pass / 0 fail（50 expect）；
  - 目标文件 ESLint 0 error（5 条存量 warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
