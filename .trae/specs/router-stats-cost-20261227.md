# RouterStatsCollector 成本统计修复方案

- Issue: [#872](https://github.com/cocosoft/Liri/issues/872) `[bug] RouterStatsCollector 路由成本/节省字段恒为 0，baselineModel 未参与计算`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/router/RouterStatsCollector.ts`
  - `app/tests/ai/routerStatsCost.test.ts`（新增）

## 1. 目标与根因

`recordRouteCost` 丢弃 `CostTracker.addCost` 返回值，`actualCostUSD/baselineCostUSD/savedUSD` 硬编码 0，`baselineModel` 未使用；`resolveBaselineModel` 的 tier 参数与 `durationMs` 未使用。

**成功标准**：
- actualCostUSD 取 `costTracker.addCost` 返回值；
- baselineCostUSD 使用 `getModelPricing(baselineModel)` + `calculateTotalCost`（与 CostTracker 同参数口径）计算；
- savedUSD = `max(0, baseline - actual)`；
- record 写入三字段；清理未使用变量/参数；新增 `getRecords()` 返回副本；
- stats disabled 时不记录。

## 2. 实施原则

- 复用 `@openliri/infra/cost` 的定价/计算函数（CS01），不重复实现成本公式；
- 保持构造参数与既有方法签名兼容（仅新增 `getRecords`、删除私有未用 tier 参数）；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/routerStatsCost.test.ts`：
  - fake CostTracker `{ addCost: () => 0.002 }`（cast）；
  - config defaultTier medium、tiers simple `m-simple` / medium `m-baseline`、stats enabled；
  - `await collector.recordRouteCost({provider:'p',model:'m-cheap',tier:'simple',reason:'x'}, {inputTokens:1000, outputTokens:500})`；
  - 断言 `getRecords()[0].actualCostUSD === 0.002`；baseline 等于 `calculateTotalCost(getModelPricing('m-baseline'), 1000, 500, 0, 0, 0, 'standard', 0, 1)`；saved 等于 `max(0, baseline - 0.002)`（当前 actual/baseline/saved 均 0，RED）；
  - config `stats.enabled=false` 时 `getRecords()` 为空。
- 先运行确认失败（RED）。

### Task 2：实现

- `RouterStatsCollector.ts`：
  - import `getModelPricing` / `calculateTotalCost`；
  - `resolveBaselineModel(config: RouterConfig)` 去掉未用 tier 参数；
  - `recordRouteCost`：
    ```ts
    const { inputTokens, outputTokens, sessionId } = costParams;
    const cacheReadTokens = costParams.cacheReadTokens ?? 0;
    const cacheCreationTokens = costParams.cacheCreationTokens ?? 0;
    const actualCostUSD = this.costTracker.addCost(
      decision.model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens
    );
    const baselineModel = this.tierBaselineModels.get(tier) ?? 'unknown';
    const baselinePricing = getModelPricing(baselineModel);
    const baselineCostUSD = calculateTotalCost(
      baselinePricing, inputTokens, outputTokens,
      cacheCreationTokens, cacheReadTokens, 0, 'standard', 0, 1
    );
    const savedUSD = Math.max(0, baselineCostUSD - actualCostUSD);
    ```
    record 写入 actual/baseline/saved；logger.debug 补充成本字段；
  - 新增 `getRecords(): RouterCostRecord[] { return [...this.records]; }`。

### Task 3：验证与交付

- 运行新测试 + `smartRouter*`、`tierResolverFallbackAndChain`、`retryPolicy`、`routerConfigUpdateValidation`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #872`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定 actual/baseline/saved 数值关系与 disabled 不记录行为。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| baseline pricing 取价来源 | 使用与 CostTracker 相同的 `getModelPricing`（DB/注册表投影 + 兜底价） |
| CostTracker 被调用两次 | 仅调用一次 addCost（实际成本），baseline 用纯计算不写账本 |
| 负数/精度 | saved clamp >=0；成本精度沿用 calculateTotalCost |
| getRecords 暴露内部数组 | 返回浅拷贝数组 |

## 6. 明确不做

- 不改 CostTracker/定价计算实现。
- 不改 RouterStatsCollector 构造参数/统计聚合方法。
- 不新增持久化统计查询 API。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #872）
- `RouterStatsCollector.ts`：`actualCostUSD` 取 `costTracker.addCost` 返回值；baseline 使用 `getModelPricing(baselineModel)` + `calculateTotalCost`（与 CostTracker 同参数口径）计算；`savedUSD = max(0, baseline - actual)`；record 写入三字段、debug 日志补充成本字段；清理未使用 `durationMs`/tier 参数；新增 `getRecords()` 返回副本。
- 新增 `routerStatsCost.test.ts`：fake CostTracker + 显式 baseline 计算断言 actual/baseline/saved；stats disabled 不记录。
- 验证：智能路由定向回归 **30 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
