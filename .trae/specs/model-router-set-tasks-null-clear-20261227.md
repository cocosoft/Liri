# setTasks null 清空语义修复方案

- Issue: [#343](https://github.com/cocosoft/Liri/issues/343) `[bug] 任务分工保存 null 清空路由被静默忽略：setTasks 只处理空串`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/modelRouter.ts`
  - `app/tests/ai/ModelRouterSetTasks.test.ts`（追加用例）

## 1. 目标与根因

`handleSaveTasks` / `findInvalidTaskAssignmentValues` 契约允许 `null`（清空路由），但 `ModelRouter.setTasks()` 只对 `modelId === ''` 执行删除；`null`/`undefined` 被 `if (modelId)` 跳过，API 返回成功却未清空。

**成功标准**：`setTasks({ task: null | '' | undefined })`（非 default）均删除 DB 配置与 `_taskCache` 并通知变更；`default` 仍静默跳过；非空值仍 `setConfig source='user'`。

## 2. 实施原则

- 最小改动：`else if (modelId === '' && taskType !== 'default')` 改为 `else if (taskType !== 'default')`（此时 `if (modelId)` 已排除所有 truthy；形状校验限定合法 falsy 为 ''/null/undefined）。
- 更新注释说明 null/undefined 同样清空；TDD 先写 spy 测试。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 在 `app/tests/ai/ModelRouterSetTasks.test.ts` 追加用例：
  - spy `initialize`/`setConfig`/`deleteConfig`；
  - `seed({ tasks: { generator: 'uuid' } })`；`await router.setTasks({ generator: null } as unknown as TaskModelConfig)`；
  - 断言 `delSpy` called with `'generator'`、`setSpy` not called、`_taskCache.has('generator') === false`、`resolveRole('generator') === ''`；
  - 混合提交：`{ chat: 'new-chat', verifier: null }` ⇒ chat upsert + verifier delete；
  - finally 恢复 spies。
- 先运行确认失败（RED：null 未删除）。

### Task 2：实现

- `modelRouter.ts` `setTasks`：
  ```ts
  if (modelId) {
    await appModelConfigService.setConfig(taskType, { model: modelId, source: 'user' });
    this._taskCache.set(taskType, modelId);
  } else if (taskType !== 'default') {
    // 空串 / null / undefined 均视为清除该任务配置
    await appModelConfigService.deleteConfig(taskType);
    this._taskCache.delete(taskType);
  }
  ```

### Task 3：验证与交付

- 运行 `ModelRouterSetTasks.test.ts` + `taskRoutingValidation.test.ts`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #343`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 新增 null/混合用例；现有空串/default 用例保持；`beforeEach/afterEach` 快照还原避免单例泄漏。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 误把非法值（0/false）当清空 | `handleSaveTasks` 形状校验拒绝非字符串/非 null；直接调用方传非法值历史也未定义；可接受 |
| default 被删导致异常 | 保留 `taskType !== 'default'` 跳过 |
| 单例状态泄漏 | 既有 afterEach 快照还原 |

## 6. 明确不做

- 不改 `findInvalidTaskAssignmentValues` / `validateTaskRoutingTargets`。
- 不改前端 TaskAssignment（已用空串清空）。
- 不改 `default` 不可删除策略。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #343）
- `modelRouter.ts`：`setTasks()` 的清除分支放宽为 `else if (taskType !== 'default')`，`''` / `null` / `undefined` 均调用 `deleteConfig` + `_taskCache.delete`；非空值仍 `setConfig source='user'`；`default` 仍跳过。
- `ModelRouterSetTasks.test.ts` 追加 null 清空与混合提交用例。
- 验证：定向回归 **31 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/mcp/mcpOfflineSearchFallback.test.ts` 与 2 个 memory 测试既有类型错误）阻断，本次改动文件无类型报错。
