# kernel calculateCost fastMultiplier 安全钳制修复方案

- Issue: [#1032](https://github.com/cocosoft/Liri/issues/1032) `[bug][kernel] calculateCost 的 fastMultiplier 未校验，负值/NaN/Infinity 使快速模式成本为负或 NaN/Infinity`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/pricing.ts`
  - `packages/kernel/tests/pricing.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `fastMultiplier: NaN` 使快速模式 `total`/分项换算为 NaN | 乘数直接参与乘法，未校验有限性 |
| 负乘数产生负成本 | 未校验非负性 |
| `Infinity` 使总价为 Infinity | 未校验有限性 |
| 与 token 费率/按次单价安全钳制不变量不一致 | 仅 token 用量、token 单价、pricePerRequest 做了归一化 |

**成功标准**：仅当 `speed==='fast'` 且 `fastMultiplier` 为有限非负数时使用该乘数，否则回退 1（标准倍率）；合法正乘数（如 2/1.5）倍率语义不变；`total` 始终有限非负。

## 2. 实施原则

- 计算 `rawFastMultiplier` 后归一化：`typeof === 'number' && Number.isFinite(...) && >= 0 ? value : 1`；
- 不改 token 单价/缓存写分桶/按次计费逻辑；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 fastMultiplier 钳制测试

在 `packages/kernel/tests/pricing.test.ts` 新增 describe：

- 以 `DEFAULT_MODEL_PRICING` + 1000 input 计算标准价 `standard`；
- 对 `fastMultiplier` 为 `NaN` / `-2` / `Infinity` + `speed:'fast'`：断言 `total === standard.total`、有限且 >0；
- `fastMultiplier: 2` + `speed:'fast'`：断言 `total` 约等于 `standard.total * 2`。

先运行 `cd packages/kernel && bun test tests/pricing.test.ts` 确认 RED。

### Task 2（GREEN）：归一化快速模式乘数

修改 `pricing.ts` 的 `multiplier` 计算逻辑。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1032`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN/负值/Infinity 回退与合法乘数倍率；
- 既有 token/缓存/按次计价/注册表投影用例不回归；
- 不改 `ModelPricing` 类型定义与 `CostBreakdown` 字段。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方用 0 乘数做免费模式 | 0 为有限非负，仍允许（总价仅保留 perRequestCost） |
| 非法乘数期望抛错 | 费用计算须保持确定性有限金额；按安全钳制模式回退标准倍率 1，避免污染报表 |
| 分时价/缓存启发式 | 仅影响乘数，不改变费率计算 |

## 6. 明确不做

- 不把 `fastMultiplier` 加入 `ModelPricing` 公共必填字段；
- 不修改 `safePerTokenRate` 上限。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/pricing.ts`：`calculateCost` 中 `fastMultiplier` 仅接受有限非负数，否则回退 1。
- 回归测试（`packages/kernel/tests/pricing.test.ts`）新增 1 例，覆盖 NaN/-2/Infinity 回退与合法 2 倍乘数。
- 修复前 RED：NaN 乘数得到 total=NaN；负乘数得到负成本；Infinity 得到 Infinity。
- 修复后验证：
  - `cd packages/kernel && bun test`：211 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
