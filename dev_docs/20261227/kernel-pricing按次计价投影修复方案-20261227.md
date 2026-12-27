# kernel projectRegistryPricing 按次计价投影修复方案

- Issue: [#565](https://github.com/cocosoft/Liri/issues/565) `[bug][kernel] projectRegistryPricing 将纯按次计价模型（token 价为 0）误判为零定价返回 null，按次价丢失`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/pricing.ts`
  - `packages/kernel/tests/pricing.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 纯按次计价模型被投影为 `null` | 仅判断 `inputPer1M === 0 && outputPer1M === 0`，未考虑 `billingMode` 含 `per_request` 且 `pricePerRequest` 有效 |
| 按次价丢失、回落默认 token 定价 | `resolveModelPricing` / `getPricingFromRegistry` 见 `null` 即回落 `DEFAULT_MODEL_PRICING`（`billingMode` 未定义 → token 计费） |
| 预算闸门/成本报表金额错误 | `calculateCost` 的 `per_request` 分支因 `billingMode`/`pricePerRequest` 丢失永不命中 |

**成功标准**：`billingMode` 为 `per_request` 或 `token_and_per_request` 且 `pricePerRequest` 为有限正数时，即使 token 价为 0 也返回有效 `ModelPricing` 并透传按次字段；`billingMode` 缺省/`token` 且 token 价为 0 时仍返回 `null`（避免无意义按次价被误用）。

## 2. 实施原则

- 根因修复在 `projectRegistryPricing()` 的零定价判定，不改 `calculateCost` 与接口签名。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

在 `packages/kernel/tests/pricing.test.ts` 的 `projectRegistryPricing` 测试组新增：

1. 纯按次模型：`{ inputPer1M:0, outputPer1M:0, billingMode:'per_request', pricePerRequest:0.5 }` ⇒ 投影非 `null`、`billingMode === 'per_request'`、`pricePerRequest === 0.5`；`calculateCost(projected!, 0,0,0,0,0,'standard',0,1)` 得 `perRequestCost=0.5`、`total=0.5`；
2. `billingMode:'token'` 且仅 `pricePerRequest:0.5`（token 价 0）⇒ 仍 `null`（按次价在 token 模式下不生效，不应视为有效定价）。

先运行 `cd packages/kernel && bun test tests/pricing.test.ts` 确认 RED。

### Task 2（GREEN）：按次计价纳入有效定价判定

修改 `projectRegistryPricing()`：

```ts
const billingMode = source.billingMode ?? 'token';
const perRequestPrice = source.pricePerRequest ?? 0;
const hasPerRequestPricing =
  (billingMode === 'per_request' || billingMode === 'token_and_per_request') &&
  Number.isFinite(perRequestPrice) &&
  perRequestPrice > 0;
const hasTokenPricing =
  source.inputPer1M !== 0 || source.outputPer1M !== 0;
if (!hasTokenPricing && !hasPerRequestPricing) return null;
```

返回对象继续使用 `billingMode` / `pricePerRequest` 字段。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #565`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖纯按次投影与 token 模式下按次价忽略；
- 既有零定价 null、正常 token 投影、分时价覆盖、缓存启发式、缓存写桶测试不回归；
- 不改动 `ModelPricing` / `BillingMode` 类型。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `pricePerRequest` 为 0/负/NaN 的 per_request 模型 | 不算有效定价 ⇒ 返回 `null`（沿未知模型兜底路径，不伪造 0 定价） |
| `token_and_per_request` 且 token 价为 0、按次价 >0 | 返回按次有效定价，`calculateCost` 同时兼容按次与 token 分支 |
| `billingMode` 缺省但传了 `pricePerRequest` | 按 `token` 处理且 token 价 0 ⇒ 仍 `null`，保持既有行为 |

## 6. 明确不做

- 不改 `calculateCost` 的按次计价公式与 `safeTokens` 钳制；
- 不改 `official-pricing.ts` 校验逻辑与 `resolveModelPricing` 回落逻辑。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/pricing.ts`：`projectRegistryPricing` 将有效按次计价（`billingMode` 含 `per_request` 且 `pricePerRequest` 有限正数）纳入非零定价判定。
- 回归测试（`packages/kernel/tests/pricing.test.ts`）新增 1 例，覆盖纯按次模型投影与按次计费、以及 token 模式下按次价忽略。
- 修复前 RED：纯按次模型投影返回 `null`。
- 修复后验证：
  - `cd packages/kernel && bun test`：171 pass / 0 fail（21 files）
  - `cd packages/kernel && bun run typecheck`：通过
