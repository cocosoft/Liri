# 智能路由部分配置更新合并修复方案

- Issue: [#626](https://github.com/cocosoft/Liri/issues/626) `[bug] 智能路由部分配置更新丢失 tiers/fallback 等字段导致运行时失效`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/SmartRouter.ts`
  - `app/tests/ai/smartRouterUpdateConfig.test.ts`（新增）

## 1. 目标与根因

前端 `routerService.updateConfig` 按 Partial 发送 `{enabled, defaultTier, sessionSticky}`，后端 `handleRouterUpdateConfig` 直接 `router.updateConfig(config)`；`SmartRouter.updateConfig` 原来 `this.config = config` 全量替换，导致 `tiers/judge/fallback/zeroUsageRetry/transientRetry/stats` 丢失。`tiers` 变 `undefined` 后 `TierResolver.resolve` 访问 `config.tiers[tier]` 抛 TypeError，智能路由运行时失效直到重启。

**成功标准**：
- `SmartRouter.updateConfig(Partial<RouterConfig>)` 合并当前配置：忽略 undefined、标量用合并值、tiers 浅合并、可选字段显式提供才覆盖；
- 合并结果用于 `this.config`、`tierResolver.updateConfig`、重建 `JudgeService`（保留旧 classifyLocal/cloudProvider）；
- 前端部分更新不再破坏 tiers/其它运行时配置；`enabled:false` 等行为保持。

## 2. 实施原则

- 签名放宽为 `Partial<RouterConfig>`（兼容全量调用方）；
- 显式空数组/对象（如 `fallback: []`、`tiers: {}`）按用户清空/无变更语义处理：tiers 浅合并 `{...old, ...patch}`，`fallback: []` 覆盖为空；undefined 不覆盖；
- 不修改前端/接口持久化格式（持久化本已 merge）；不引入额外依赖。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/smartRouterUpdateConfig.test.ts`：
  - spy `ModelRouter.getInstance()` 假对象（getPhaseMapping/resolveWithPhase/resolve）；finally restore；
  - 构造完整 RouterConfig（enabled true, defaultTier medium, sessionSticky true, 四档 tiers, fallback, zeroUsageRetry, transientRetry, stats）；
  - 用例 1：`router.updateConfig({ enabled: true, defaultTier: 'medium', sessionSticky: false } as unknown as RouterConfig)`（模拟前端部分载荷）⇒ `getConfig().tiers` 保留四档、fallback/retry/stats 保留、sessionSticky=false；`router.resolve(RouteKey.CHAT,{message:'hi'})` 返回档位模型（当前 tiers 丢失导致异常/失败，RED）；
  - 用例 2：部分 tiers 更新 `{tiers:{complex:{model:'m-complex2'}}}` ⇒ 只覆盖 complex，simple/medium/reasoning 保留；
  - 用例 3：显式 `fallback: []` 清空；`enabled:false` 走关闭分支返回静态模型。
- 先运行确认失败（RED）。

### Task 2：实现

- `SmartRouter.updateConfig(config: Partial<RouterConfig>): void`：
  ```ts
  const patch = Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined)
  ) as Partial<RouterConfig>;
  const merged: RouterConfig = {
    ...this.config,
    ...patch,
    enabled: patch.enabled ?? this.config.enabled,
    defaultTier: patch.defaultTier ?? this.config.defaultTier,
    sessionSticky: patch.sessionSticky ?? this.config.sessionSticky,
    tiers: { ...this.config.tiers, ...(patch.tiers ?? {}) },
  };
  this.config = merged;
  this.tierResolver.updateConfig(merged);
  // 重建 JudgeService（提取旧 classifyLocal/cloudProvider，传 merged.judge）
  ```

### Task 3：验证与交付

- 运行新测试 + `smartRouterPhaseAndJudge.test.ts` + `sessionStickyRouting.test.ts` + `tierResolverFallbackAndChain.test.ts`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #626`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖部分标量更新保留 tiers/可选字段、部分 tiers 合并、显式清空 fallback、enabled=false 关闭分支。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 传 undefined 字段覆盖旧值 | 过滤 undefined patch |
| tiers 部分更新丢其它档位 | 浅合并 `{...old.tiers, ...patch.tiers}` |
| JudgeService 重建丢 classifyLocal/cloudProvider | 沿用既有提取逻辑，仅替换 judgment config |
| 全量调用方行为变化 | 兼容：全量 config 字段均提供时 patch 覆盖全部；tiers merge 结果等价 |

## 6. 明确不做

- 不改 `TierResolver.resolve` 回退逻辑（#607 已修）。
- 不改 `handleRouterUpdateConfig` 持久化与路由契约。
- 不改前端 RouterConfigPanel（仍发 partial）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #626）
- `SmartRouter.updateConfig(config: Partial<RouterConfig>)`：过滤 undefined 字段；`enabled/defaultTier/sessionSticky` 用 `??` 保留旧值；`tiers` 与旧 tiers 浅合并；其余可选字段（judge/fallback/retry/stats 等）仅显式提供时覆盖；merged config 用于 `this.config`、`tierResolver.updateConfig`、重建 JudgeService（保留旧 classifyLocal/cloudProvider）。
- 新增 `smartRouterUpdateConfig.test.ts`：模拟前端只传 enabled/defaultTier/sessionSticky 保留 tiers/fallback/retry/stats 且可正常 resolve；部分 tiers 合并；显式 fallback: [] 清空与 enabled:false 关闭分支。
- 验证：定向回归 **25 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/oauth/baseOAuthProviderRefreshValidation.test.ts`、`tests/tools/AgentTool/*.test.ts` 既有类型错误）阻断，本次改动文件无类型报错。
