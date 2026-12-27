# 智能路由 TierResolver 回退标签与 FallbackChain 超时修复方案

- Issue: [#607](https://github.com/cocosoft/Liri/issues/607) `[bug] 智能路由 TierResolver 回退档位标签错误与 FallbackChain 超时定时器泄漏/信号未传递`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/TierResolver.ts`
  - `app/src/ai/router/FallbackChain.ts`
  - `app/tests/ai/tierResolverFallbackAndChain.test.ts`（新增）

## 1. 目标与根因

1. `TierResolver.resolve(tier)` 使用 `tiers[tier] || tiers[defaultTier]` 但返回 `tier` 请求档位/错误 reason；且请求档位存在但 model 为空串时不回退默认档位。导致实际模型与 `decision.tier` 不一致，错误写入会话黏性 / lastActiveTier / 状态栏 / 路由统计。
2. `FallbackChain.executeFallbackChain` 异常分支 `clearTimeout(undefined as ...)` 未清理真实 timer；`AbortController.signal` 未传给 `execute`，`timeoutMs` 无法中断执行。

**成功标准**：
- TierResolver 仅当请求档位存在且 model 非空时使用请求档位；否则回退 defaultTier（model 非空）；返回实际档位和清楚的 reason；全部不可用返回空 model、defaultTier。
- FallbackChain `execute` 可接收可选 AbortSignal，成功/失败都清理定时器；超时后 signal abort 能通知 execute。

## 2. 实施原则

- 不改变 `TierResolver.resolve` 同步签名与 provider 解析逻辑（`providerHint` / inferProvider 保持）。
- `FallbackChain` execute 第三参数可选，向后兼容现有两参调用者。
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/tierResolverFallbackAndChain.test.ts`：
  - `TierResolver`：
    - config `defaultTier:'medium'`, `tiers:{medium:{model:'m-medium'}}`；`resolve('reasoning')` ⇒ `model==='m-medium'`、`tier==='medium'`、reason 明确回退；
    - config `tiers:{complex:{model:''}, medium:{model:'m-medium'}}`；`resolve('complex')` ⇒ `m-medium`/`medium`；
    - config `tiers:{simple:{model:'m-simple'}, medium:{model:'m-medium'}}`；`resolve('simple')` ⇒ `m-simple`/`simple`；
    - 全部 model 空 ⇒ `model===''` 且 `tier==='medium'`。
  - `executeFallbackChain`：
    - timeoutMs=10，execute 接收第三参数 signal 并监听 abort reject；`Promise.race` 200ms 兜底；断言抛 AggregateError（当前 signal 未传递 ⇒ 挂起返回 timeout 哨兵，RED）；
    - 成功与失败路径清理定时器：spy `clearTimeout` 断言存在非 undefined 参数调用（可选）。
  - 先运行确认失败（RED）。

### Task 2：实现

- `TierResolver.ts`：
  ```ts
  const requested = this.config.tiers[tier];
  const fallback = this.config.tiers[this.config.defaultTier];
  const useRequested = Boolean(requested?.model);
  const tierConfig = useRequested ? requested! : fallback?.model ? fallback : requested ?? fallback;
  const resolvedTier: RouterTier = useRequested ? tier : this.config.defaultTier;
  if (!tierConfig?.model) {
    logger.warning('TierResolver: 无可用 tier 配置，使用默认', { tier });
    return { provider: '', model: '', tier: this.config.defaultTier, reason: `无 tier=${tier} 可用模型配置，使用默认` };
  }
  ...
  return {
    provider: providerId,
    model: tierConfig.model,
    tier: resolvedTier,
    reason: useRequested
      ? `TierResolver: ${tier} → ${tierConfig.model}${...}`
      : `TierResolver: 无 tier=${tier} 可用模型，回退 ${resolvedTier} → ${tierConfig.model}${...}`,
  };
  ```
- `FallbackChain.ts`：
  - `execute: (ref: RouterModelRef, tier: RouterTier, signal?: AbortSignal) => Promise<RouteDecision>`；
  - try/catch/finally around timer/controller:
    ```ts
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const decision = await execute(ref, tier, controller.signal);
      ...
      return ...
    } catch (error) {
      ...
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    ```

### Task 3：验证与交付

- 运行新测试 + `smartRouterPhaseAndJudge.test.ts` + `sessionStickyRouting.test.ts` + `retryPolicy.test.ts`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #607`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖 TierResolver 缺档/空模型/正常/全空四种情况，FallbackChain 超时 abort 与定时器清理。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 请求档位 model 空串回退 defaultTier 改变行为 | 符合「无可用模型配置」语义；仅空串/缺失触发 |
| 全部 tier 空模型 | 返回空 model 与 defaultTier，不抛错；调用方已有空 model 回退链 |
| execute 旧实现忽略 signal | 第三参数可选，旧实现照常工作；仅清理 timer |
| timer 在 return 路径未清 | finally 统一 clearTimeout |

## 6. 明确不做

- 不改 `SmartRouter` 的 Judge/sticky/phase 逻辑（#588 已修）。
- 不改 `FallbackChain` 抛 AggregateError 语义。
- 不改 `TierResolver` providerHint/inferProvider 语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #607）
- `TierResolver.ts`：仅请求档位存在且 `model` 非空时使用请求档位；缺失/空串回退 `defaultTier`（要求其 model 非空），返回实际 `tier` 与明确回退 reason；全部模型为空返回空 model + `tier=defaultTier`；日志记录 `tier/resolvedTier/model/provider`。
- `FallbackChain.ts`：`execute` 可选接收 `AbortSignal` 并传入 `controller.signal`；try/catch/finally 统一 `clearTimeout(timer)`，移除 `clearTimeout(undefined ...)`；超时 abort 可通知执行函数。
- 新增 `tierResolverFallbackAndChain.test.ts`：TierResolver 缺档/空模型/正常/全空 4 用例 + FallbackChain 超时 AbortSignal/AggregateError 与失败路径定时器清理 2 用例。
- 验证：定向回归 **35 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/tools/AgentTool/*.test.ts` 既有类型错误）阻断，本次改动文件无类型报错。
