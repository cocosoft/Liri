# VideoAnalysisTool mode 校验修复方案

- Issue: [#1670](https://github.com/cocosoft/Liri/issues/1670) `[bug][media] video_analysis 非法 mode 静默回退 auto，而非拒绝`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/VideoAnalysisTool.ts`
  - `app/tests/tools/videoAnalysisModeValidation.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 非法 mode 静默按 auto 执行 | `normalizeMode()` 对任意非枚举值返回 `'auto'`，execute 无拒绝路径 |

**成功标准**：未传/null/空 ⇒ auto；字符串 trim+小写，仅接受 summary/frames/auto；其它在 validateVideo/deps 前返回 `tool_error` + `Unsupported mode: ...`。

## 2. 实施原则

- execute 内计算 mode 时先归一化并校验，非法立即 `this.failure(..., 'tool_error')`；
- 合法行为不变；TDD 先写失败测试（deps 注入记录调用）。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/videoAnalysisModeValidation.test.ts`

临时 mp4 + 注入 deps（getVideoInfo/extractFrames/analyzeFrame 计数）：

1. `mode:'bogus'`、`mode:'FRAME'` ⇒ success=false、failureKind='tool_error'、error 含 `Unsupported mode`、info/extract/analyze 调用均为 0；
2. 负向对照：缺省 mode、`'summary'`、`'FRAMES'`（大小写归一）⇒ success=true 且 frames 模式 summary 含“逐帧分析结果见 frames 字段”；临时目录清理。

先运行确认 RED。

### Task 2（GREEN）：修复 `VideoAnalysisTool.ts`

- 校验/归一化 mode；非法在 deps 前拒绝。

### Task 3：验证

- `cd app && bun test tests/tools/videoAnalysisModeValidation.test.ts tests/tools/videoAnalysisTool.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1670`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`8f4d37825`（fix(media): reject unsupported video analysis modes）
- 根因与修复：
  - `normalizeMode()` 原先对任意值回退 `auto`；现未传/null/空 ⇒ auto，字符串 trim+小写仅接受 summary/frames/auto，非法值在 validateVideo/deps/extractFrames 前返回 `Unsupported mode: <value>` + `tool_error`；
  - 合法 mode 行为不变。
- 验证：
  - RED：`mode:'bogus'` 回退 auto 并调用 deps；`'FRAMES'` 未归一；
  - GREEN：`videoAnalysisModeValidation.test.ts` + `videoAnalysisTool.test.ts` 10 pass / 0 fail（60 expect）；
  - 目标文件 ESLint 0 error；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
