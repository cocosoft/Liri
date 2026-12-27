# kernel calculateCost 一小时缓存写计费修复方案

- Issue: [#534](https://github.com/cocosoft/Liri/issues/534) `[bug][kernel] calculateCost 双缓存写桶同时传入时按 max 合并再拆分，1 小时缓存写少计费且 5 分钟 token 被误归类`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/pricing.ts`
  - `packages/kernel/tests/pricing.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 5 分钟与 1 小时缓存写同时传入时少计费 | 代码先用 `max(cacheCreationTokens, oneHour)` 合并总量，再减去 oneHour 当 5 分钟量 |
| 5 分钟 token 被误归类为 1 小时 token | 例：5min=100、1h=50 时被算成 5min=50、1h=50，丢失 50 个 token 的 1x 费用 |

**成功标准**：两个桶独立计费：`5min × writeRate + 1h × writeRate × 1.6`；单桶（仅 5min 或仅 1h）与负/NaN/Infinity 钳制语义保持不变。

## 2. 实施原则

- 根因修复在 `calculateCost()` 的缓存 token 分桶计算，不改签名、返回结构或其他费用项。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

在 `packages/kernel/tests/pricing.test.ts` 的 `calculateTotalCost` 测试组新增：

1. 双桶并存：`calculateCost(PRICING, 0, 0, 100, 0, 0, 'standard', 50).cacheCreationCost` 期望 `100×3.75/1M + 50×3.75/1M×1.6 = 0.000675`（修复前 0.000488）；
2. 仅 1 小时桶：`cacheCreationTokens=0, oneHour=100` ⇒ `cacheCreationCost = 100×3.75/1M×1.6 = 0.0006`；
3. 既有「仅 5 分钟桶」用例保持不变。

先运行 `cd packages/kernel && bun test tests/pricing.test.ts` 确认 RED。

### Task 2（GREEN）：独立分桶计费

修改 `packages/kernel/src/core/pricing.ts`：

```ts
const safeOneHourCacheCreation = safeTokens(oneHourCacheCreationTokens);
const safeFiveMinuteCacheCreation = safeTokens(cacheCreationTokens);
```

删除 `totalCacheCreation = Math.max(...)` 与 `totalCacheCreation - safeOneHourCacheCreation` 合并逻辑；`cacheCreationCost` 公式保持不变（5min × writeRate + 1h × writeRate × 1.6）。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #534`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖双桶并存与仅 1 小时桶；
- 既有 5 分钟/缓存读/缓存写价缺失启发式/负值钳制/兜底价测试不回归；
- 不改动 `projectRegistryPricing` 与 `resolveTimeBasedPricing`。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 若有调用方误把 `cacheCreationTokens` 当「含 1 小时的总量」且同时传 oneHour | 函数 JSDoc 已明确 `cacheCreationTokens` 为 5 分钟缓存写、oneHour 为独立 1 小时桶；按契约修正 |
| 当前无 1 小时采集来源（默认 0） | 修复后单桶路径数值逐字不变；双桶路径仅修正错误数值 |

## 6. 明确不做

- 不新增 `oneHourCacheCreationTokens` 的数据采集链路；
- 不改 `CostBreakdown` 字段结构或 `roundCost` 精度。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/pricing.ts`：删除 `max(cacheCreation, oneHour)` 合并再拆分的逻辑，5 分钟与 1 小时缓存写 token 各自独立计费。
- 回归测试（`packages/kernel/tests/pricing.test.ts`）新增 1 例，覆盖双桶并存与仅 1 小时桶的 `cacheCreationCost`。
- 修复前 RED：双桶用例返回 0.000488（期望 0.000675）。
- 修复后验证：
  - `cd packages/kernel && bun test`：160 pass / 0 fail（19 files）
  - `cd packages/kernel && bun run typecheck`：通过
