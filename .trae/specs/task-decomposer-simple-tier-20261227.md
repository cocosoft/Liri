# TaskDecomposer 简单分解 tier 传递修复方案

- Issue: [#980](https://github.com/cocosoft/Liri/issues/980) `[bug] TaskDecomposer 简单分解丢弃已计算 tier，OrchEngine 二次调用 Judge`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/TaskDecomposer.ts`
  - `app/tests/ai/taskDecomposerSimpleTier.test.ts`（新增）

## 1. 目标与根因

`simpleDecompose` 调用 `classifyFn` 算出 tier 写入 `mainTier`，但唯一子任务未写 `tier`，导致 `OrchEngine` 传 `tierHint: undefined`，`SmartRouter.decide` 再次执行 Judge 分类（重复模型调用、结果可能不一致）。

**成功标准**：
- `simpleDecompose` 返回的唯一子任务带 `tier`（classifyFn 返回的 tier；抛错/未配置时 `'medium'`）；
- 既有 LLM 分解路径/`parseDecomposition` 行为不变；
- 单测覆盖 classify 成功/抛错/无 classifyFn 三种路径。

## 2. 实施原则

- 只需把已计算的 `tier` 写入子任务字段，不改变 `mainTier`/描述/状态；
- 不修改 SmartRouter/OrchEngine；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/taskDecomposerSimpleTier.test.ts`：
  - fake `classifyFn` 返回 `{tier:'simple',confidence:0.9,reason:'x',source:'local'}` ⇒ `decompose('hi')` `mainTier==='simple'` 且 `subTasks[0].tier==='simple'`（当前 undefined，RED）；
  - `classifyFn` 抛错 ⇒ `mainTier==='medium'` 且 `subTasks[0].tier==='medium'`（当前 undefined，RED）；
  - 无 classifyFn 且无 decomposerProvider ⇒ `mainTier==='medium'` 且 `subTasks[0].tier==='medium'`（当前 undefined，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `TaskDecomposer.ts` `simpleDecompose` 的唯一子任务对象增加 `tier,` 字段。

### Task 3：验证与交付

- 运行 `taskDecomposerSimpleTier` + `taskDecomposerJsonParsing`、`orchEngineDependencies`、`smartRouterPhaseAndJudge`、`retryPolicy`、`fallbackChainTimeoutBudget`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #980`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定三条路径的 tier 传递；既有分解解析/编排依赖测试回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| classifyFn 抛错时把 tier 定为 medium | 在 catch 后仍写 `tier`（默认 medium），避免 decide 再次调用失败 Judge |
| 下游依赖 SubTask.tier 可选 | 仅补充值，不改变类型/其它消费方 |
| LLM 分解路径 | 不修改 `llmDecompose/parseDecomposition` |

## 6. 明确不做

- 不改 OrchEngine 执行逻辑。
- 不改 SmartRouter.decide tierHint 语义。
- 不改 decompose prompt/schema。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #980）
- `TaskDecomposer.ts`：`simpleDecompose` 的唯一子任务增加 `tier` 字段（classifyFn 返回值；抛错/未配置时默认 medium）。
- 新增 `taskDecomposerSimpleTier.test.ts`：覆盖 classifyFn 成功/抛错/无 classifyFn 三条路径的 `mainTier` 与子任务 tier。
- 验证：智能路由定向回归 **29 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
