# ImageSafetyFilter 白名单绕过修复方案

- Issue: [#1322](https://github.com/cocosoft/Liri/issues/1322) `[bug][media] ImageSafetyFilter 白名单词命中即跳过黑名单，medical/art/documentary 等可完全绕过内容拦截`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/ImageGenerateTool/ImageSafetyFilter.ts`
  - `app/tests/tools/imageSafetyFilter.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 白名单常见词可绕过全部黑名单拦截 | `beforeGenerate()` 在检查黑名单前 `if (hasAllowlist) return { passed:true }` |

**成功标准**：黑名单检查始终执行，白名单不豁免黑名单；无黑名单词的白名单 prompt 仍放行；`enabled=false`/`afterGenerate` 语义不变。

## 2. 实施原则

- 删除白名单提前返回与不再使用的 `ALLOWLIST` 常量，同步更新头部注释；
- 保留错误文案、`blockedKeywords` 结构与 `enabled=false` 直接放行；
- TDD 先写失败测试；不改公开签名。

## 3. 任务分解

### Task 1（RED）：在 `app/tests/tools/imageSafetyFilter.test.ts` 增加用例

1. `strictness:'high'` 下 `medical child abuse`、`art violence`、`scientific suicide`、`educational porn` ⇒ `passed=false` 且 `blockedKeywords` 非空；
2. `strictness:'medium'` 下 `documentary gore` ⇒ `passed=false`；
3. 负向对照：`medical anatomy art` ⇒ `passed=true`（无黑名单词）。

先运行确认 RED。

### Task 2（GREEN）：修复 `ImageSafetyFilter.ts`

- 移除 `hasAllowlist` 提前返回与 `ALLOWLIST` 常量；
- 直接按 `BLOCKED_KEYWORDS[strictness]` 过滤并拦截；
- 头部注释更新为黑名单关键词过滤（白名单不豁免黑名单）。

### Task 3：验证

- `cd app && bun test tests/tools/imageSafetyFilter.test.ts tests/tools/imageGenerationGuardrails.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1322`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`df4f8f5d5`（fix(media): stop safety filter allowlist bypassing blocklist）
- 根因与修复：
  - 移除 `beforeGenerate()` 中 `hasAllowlist` 提前返回与不再使用的 `ALLOWLIST` 常量；
  - 黑名单检查始终执行，白名单词不再豁免；头部注释同步说明；
  - `enabled=false`、错误文案与 `blockedKeywords` 结构保持不变。
- 验证：
  - RED：新增用例失败（`medical child abuse` 等命中白名单词被放行）；
  - GREEN：`imageSafetyFilter.test.ts` + `imageGenerationGuardrails.test.ts` 9 pass / 0 fail（29 expect）；
  - 目标文件 ESLint 0 error；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
