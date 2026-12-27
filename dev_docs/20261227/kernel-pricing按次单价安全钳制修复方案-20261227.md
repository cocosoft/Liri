# kernel calculateCost 按次单价安全钳制修复方案

- Issue: [#733](https://github.com/cocosoft/Liri/issues/733) `[bug][kernel] calculateCost 未钳制 pricePerRequest 负值/非有限值，按次计费产生负成本或 Infinity`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/pricing.ts`
  - `packages/kernel/tests/pricing.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 负 `pricePerRequest` 产生负 `perRequestCost`/`total` | `perRequestCost = requestCount * (pricing.pricePerRequest || 0)`，负数 truthy 被原样使用 |
| `Infinity` 单价产生 `Infinity` 金额 | 未对按次单价做有限性/非负校验 |
| 与 token 侧安全 clamp 不变量不一致 | `safeTokens`/`safePerTokenRate` 已拒绝负/NaN/Infinity，按次分支遗漏 |

**成功标准**：`pricePerRequest` 仅接受有限正数，负值/NaN/±Infinity/缺失一律按 0 计费；正有限按次单价（`per_request` / `token_and_per_request`）与 `requestCount` 钳制语义不变。

## 2. 实施原则

- 在 `calculateCost()` 中引入 `perRequestRate` 归一化（有限且 >0 才生效，否则 0），不套用 `$1/token` 上限；
- 不改 `safeTokens`、`projectRegistryPricing` 与其它费用项；
- TDD：先写失败回归测试确认 RED，再最小修复。

## 3. 任务分解

### Task 1（RED）：新增按次单价钳制测试

在 `packages/kernel/tests/pricing.test.ts` 新增：

1. `{...PRICING, billingMode:'per_request', pricePerRequest:-0.5}` + `requestCount=1` ⇒ `perRequestCost=0`、`total=0`；
2. `pricePerRequest: Infinity` ⇒ `perRequestCost=0`、`total=0`；
3. 正有限单价 0.5 仍得 `perRequestCost=0.5`、`total=0.5`（既有纯按次投影用例亦保障）。

先运行 `cd packages/kernel && bun test tests/pricing.test.ts` 确认 RED。

### Task 2（GREEN）：归一化按次单价

修改 `pricing.ts`：

```ts
const perRequestRate =
  typeof pricing.pricePerRequest === 'number' &&
  Number.isFinite(pricing.pricePerRequest) &&
  pricing.pricePerRequest > 0
    ? pricing.pricePerRequest
    : 0;
const perRequestCost =
  billingMode === 'per_request' || billingMode === 'token_and_per_request'
    ? safeTokens(requestCount) * perRequestRate
    : 0;
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #733`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖负值与 Infinity 钳制、正有限按次价不回归；
- 既有 token/缓存写分桶/兜底价/注册表投影测试全部不回归；
- 不改 `CostBreakdown` 字段与 `roundCost` 精度。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖负按次价做折扣 | 费用单价负值属非法数据；折扣应走专门折扣/减免逻辑，不通过负单价抵消 |
| `pricePerRequest` 为 0 或缺省 | `perRequestRate=0`，按次成本 0，与既有行为一致 |
| 大额正单价 | 未设上限（区别于 per-token 上限），仅要求有限正数，支持高价按次模型 |

## 6. 明确不做

- 不修改 `projectRegistryPricing` 的按次有效性判定（已拒绝非正/非有限）；
- 不新增按次计费上限配置。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/pricing.ts`：`calculateCost` 对 `pricePerRequest` 归一化为有限正数（否则 0）后再乘以 `safeTokens(requestCount)`。
- 回归测试（`packages/kernel/tests/pricing.test.ts`）新增 1 例，覆盖负值/Infinity 钳制与正有限单价不回归。
- 修复前 RED：`pricePerRequest:-0.5` 返回 `perRequestCost=-0.5`、`total=-0.5`。
- 修复后验证：
  - `cd packages/kernel && bun test`：192 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
