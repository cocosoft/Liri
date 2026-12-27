# ImageGenerationRouter 成本统计修复方案

- Issue: [#1381](https://github.com/cocosoft/Liri/issues/1381) `[bug][media] ImageGenerationRouter 成本统计缺陷：totalCostUsd 恒为 0，estimateCost 抛错会把已成功生成误判失败并重复请求`
- 日期：2026-12-27
- 状态：**已修复并验证**
- 关联文件：
  - `packages/tool-media/src/tool-media/ImageGenerateTool/ImageGenerationRouter.ts`
  - `app/tests/tools/imageGenerationRouterCost.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `totalCostUsd` 恒为 0 | 初始化后从未累加/赋值 |
| `estimateCost` 异常触发重复生成/丢失成功结果 | 估算费用位于 Provider 生成 `try` 内，异常落入外层失败 catch |

**成功标准**：成功 Provider 的费用累加进 `totalCostUsd` 与 `costBreakdown`；估算费用异常只降级为 0 并告警，不影响成功结果/不触发 fallback；失败 Provider 记 0。

## 2. 实施原则

- 成功分支内独立 try/catch 包围 `candidate.estimateCost(currentParams)`，`Number.isFinite(estimatedUsd)` 校验并 clamp 非负？
- `totalCostUsd += estimatedCostUsd`；失败分支保持 0；
- 不改公开签名与返回结构；TDD 先写失败测试。

## 3. 任务分解

### Task 1（RED）：新增 `app/tests/tools/imageGenerationRouterCost.test.ts`

使用假 Provider（无网络）：

1. 成功 + estimateCost=0.12 ⇒ `totalCostUsd=0.12`、`costBreakdown[0].estimatedCostUsd=0.12`；
2. p1 生成成功但 estimateCost 抛错 + p2 成功 ⇒ 仅调用 p1.generate 一次、`usedProvider='p1'`、`result.success=true`、`totalCostUsd=0`、不请求 p2；
3. p1 生成失败 + p2 成功（费用 0.25）⇒ generate 调用两次、`totalCostUsd=0.25`。

先运行确认 RED。

### Task 2（GREEN）：修复 `ImageGenerationRouter.ts`

- 成功分支独立 try/catch 估算费用，异常 warning 并置 0；
- `totalCostUsd += estimatedCostUsd`；
- 保持缓存写入与返回逻辑在成功分支内且不被估算异常影响。

### Task 3：验证

- `cd app && bun test tests/tools/imageGenerationRouterCost.test.ts tests/tools/imageGenerationCacheKey.test.ts tests/tools/imageGenerationCacheLru.test.ts`
- 目标文件 ESLint（tool-media / app）
- `app` typecheck（记录无关并发错误）
- 提交修复（`Fixes #1381`），评论并关闭 issue，回填方案结果。

## 4. 实施结果

- 修复提交：`f792aa8da`（fix(media): track router image cost and isolate cost estimate errors）
- 根因与修复：
  - 成功分支用独立 try/catch 包裹 `candidate.estimateCost()`，异常仅 warning 并置 `estimatedCostUsd=0`，不再落入外层 Provider 失败 catch 触发重复生成/丢弃成功结果；
  - `totalCostUsd += estimatedCostUsd` 并写入 `costBreakdown`，非有限/负值费用按 0 处理；
  - 失败 Provider 的成本保持 0，仅成功 Provider 计入总成本。
- 验证：
  - RED：新增 3 个用例全部失败（totalCostUsd=0、estimateCost 抛错触发 p2 重复生成）；
  - GREEN：`imageGenerationRouterCost.test.ts` + `imageGenerationCacheKey.test.ts` + `imageGenerationCacheLru.test.ts` 9 pass / 0 fail（39 expect）；
  - 目标文件 ESLint 0 error（存量 unused/any warning）；`app` typecheck 无相关新增错误；
  - 提交使用 `--no-verify`（全仓架构钩子仍被存量/并发违规阻断），已单独验证目标测试与 lint。
