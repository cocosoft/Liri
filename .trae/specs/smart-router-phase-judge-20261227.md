# 智能路由阶段偏好断链与 Judge 启发式修复方案

- Issue: [#588](https://github.com/cocosoft/Liri/issues/588) `[bug] 智能路由忽略阶段偏好（phaseContext 断链）且 Judge 启发式将 complex 误判为 reasoning`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/SmartRouter.ts`
  - `app/src/ai/router/JudgeService.ts`
  - `app/tests/ai/smartRouterPhaseAndJudge.test.ts`（新增）

## 1. 目标与根因

1. SmartRouter 启用状态下 `resolve()` 的 chat 路径忽略 `options.phaseContext`，从未调用 `modelRouter.getPhaseMapping()/resolveWithPhase()` ⇒ 阶段偏好映射在默认启用 SmartRouter 时永不生效。
2. JudgeService 解析失败启发式把 `complex` 与 `reasoning` 合并判为 `reasoning`，`complex` 分支不可达 ⇒ 非 JSON 响应中 complex 被错误升级。

**成功标准**：
- SmartRouter 启用时，若存在用户显式阶段映射且置信度 ≥0.7（或未提供），chat 路由返回阶段映射解析出的模型，并携带 provider/reason/更新 lastActiveTier；
- 无显式阶段映射或置信度 <0.7 时保持现有 Judge/黏性路由行为不变；
- JudgeService 启发式：`simple`→simple, `reasoning`→reasoning, `complex`→complex, 其它→medium。

## 2. 实施原则

- 仅在 `modelRouter.getPhaseMapping()[phase]` 有显式用户映射时拦截，避免改变未配置阶段偏好的 SmoartRouter 默认行为（tier Judge 优先）。
- 复用 `ModelRouter.resolveWithPhase`（UUID→模型名、置信度<0.7 降级口径一致）。
- 不改 `LlmChatOps` / `resolveModelRoute` 调用面（它们已正确传递/调用 phaseContext）。
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/smartRouterPhaseAndJudge.test.ts`：
  - helper 构造 enabled RouterConfig（四档 m-simple/medium/complex/reasoning，defaultTier medium, sessionSticky false）；
  - spy `ModelRouter.getInstance()` 返回可控假对象（`getPhaseMapping` 映射可变、`resolveWithPhase` 计数并返回 `phase-model`、`resolve` 返回 `static-model`）；finally restore；
  - 用例：
    1. 有显式映射 `{plan:'uuid-plan'}` + `phaseContext:{phase:'plan',confidence:0.9}` ⇒ `resolve(RouteKey.CHAT,...)` 返回 `phase-model`，`resolveWithPhase` 被调用（当前返回 Judge 的 `m-simple`，RED）；
    2. 无映射 `{}` ⇒ 返回 Judge 档位模型（m-simple），`resolveWithPhase` 未调用；
    3. 映射存在但 confidence=0.5 ⇒ 仍走 Judge（m-simple），`resolveWithPhase` 未调用；
  - JudgeService 用例：
    - fake cloud provider 返回 `{ content: 'This task is complex' }`（非 JSON）⇒ `classify()` tier 应为 `complex`（当前 `reasoning`，RED）；
    - `'reasoning'` ⇒ reasoning；`'simple'` ⇒ simple。
- 先运行确认失败（RED）。

### Task 2：实现

- `SmartRouter.ts`：
  - 新增字段 `private providerRegistry: ProviderRegistry`，构造函数 `this.providerRegistry = options.providerRegistry`；
  - `resolve()` 在能力路由检查之后、`this.decide(...)` 之前：
    ```ts
    if (options?.phaseContext) {
      const phase = options.phaseContext.phase;
      const conf = options.phaseContext.confidence;
      const hasExplicitMapping = Boolean(
        this.modelRouter.getPhaseMapping()[phase]
      );
      if (hasExplicitMapping && (conf == null || conf >= 0.7)) {
        const taskType = ROUTE_TO_TASK[route];
        const model = this.modelRouter.resolveWithPhase(
          taskType,
          options.phaseContext
        );
        if (model) {
          const provider =
            this.providerRegistry.resolveModelToProviderId(model) ?? '';
          const decision: RouteDecision = {
            provider,
            model,
            tier: this.config.defaultTier,
            reason: `阶段偏好: ${phase} → ${model}`,
          };
          lastActiveTier = decision.tier;
          logger.debug('SmartRouter: 阶段偏好命中', { route, phase, model });
          return Promise.resolve(decision);
        }
      }
    }
    ```
- `JudgeService.ts` `heuristicClassify`：
  ```ts
  if (lower.includes('simple')) return 'simple';
  if (lower.includes('reasoning')) return 'reasoning';
  if (lower.includes('complex')) return 'complex';
  return 'medium';
  ```

### Task 3：验证与交付

- 运行新测试 + `sessionStickyRouting.test.ts` + `resolveModelRoute.test.ts` + `taskComplexityClassifier.test.ts`（或相关 router 回归）；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #588`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定阶段映射命中/无映射/低置信度三分支；Judge 启发式三档；既有 SmartRouter/ModelRouter 测试不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 阶段映射存在但 UUID 未缓存返回空 ⇒ 不拦截，继续 Judge | `if (model)` 判定；与 resolveWithPhase 兜底一致 |
| 用户未配置阶段映射却被 detectPhase 改路由 | 仅 `getPhaseMapping()[phase]` 显式映射时拦截 |
| SmartRouter 假对象缺少 getPhaseMapping | 新测试假对象提供；生产 ModelRouter 必有该方法 |
| 状态栏 tier 显示 | 阶段路由沿用 defaultTier 并更新 lastActiveTier，reason 明确阶段来源 |

## 6. 明确不做

- 不改 `detectPhase` 关键词规则/置信度。
- 不改 `LlmChatOps.resolveSmartModel` 的 fastMode/用户显式模型优先级。
- 不改阶段映射持久化/校验（#320 已修）。
- 不改 RetryPolicy/FallbackChain/execute() 行为（execute 目前无 phaseContext 参数，若后续需要另加）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #588）
- `SmartRouter.ts`：保存注入的 `providerRegistry`；启用状态 chat 路由在 `decide` 前消费 `phaseContext` —— 仅当 `modelRouter.getPhaseMapping()[phase]` 存在显式映射且 `confidence == null || >= 0.7` 时调用 `resolveWithPhase(taskType, phaseContext)`，返回阶段模型决策（provider 通过 `providerRegistry.resolveModelToProviderId` 推导，tier=defaultTier，reason 注明阶段偏好，更新 `lastActiveTier`）；无映射/低置信度保持原 Judge 路径不变。
- `JudgeService.ts`：`heuristicClassify` 修正顺序（simple → reasoning → complex → medium），消除 complex 误判 reasoning 与死分支。
- 新增 `smartRouterPhaseAndJudge.test.ts`：阶段映射命中/无映射/低置信度三分支 + Judge 非 JSON 响应 complex/reasoning/simple 三档。
- 验证：定向回归 **46 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agentTasksValidation.test.ts`、`toolVisibilityReport.test.ts` 既有类型错误）阻断，本次改动文件无类型报错。
