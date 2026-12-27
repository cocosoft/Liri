# kernel TokenTracker 预算配置边界修复方案

- Issue: [#1073](https://github.com/cocosoft/Liri/issues/1073) `[bug][kernel] TokenTracker 构造预算 maxTokensPerSession 为 NaN/负数/Infinity 时预算控制失效或误判`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/TokenTracker.ts`
  - `packages/kernel/tests/TokenTracker.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxTokensPerSession: NaN` 预算闸门永久失效 | `total >= NaN` 恒 false；`budgetRemaining` 为 NaN |
| 负数预算导致所有请求误判超预算 | `budgetRemaining` 为负、`total >= 负数` 恒 true |
| `Infinity` 预算静默失效 | `budgetRemaining` 为 Infinity，`total >= Infinity` 恒 false |
| 与 token 数值/缓存边界归一化不一致 | 构造期直接保存原始值 |

**成功标准**：`maxTokensPerSession` 为有限非负数时保留（向下取整），NaN/负数/±Infinity 回退默认 100,000；非法配置下 `budgetRemaining` 有限且预算判定可用；合法正数（如 10）与 0 的判定语义不变。

## 2. 实施原则

- 构造期：`const raw = maxTokensPerSession; this.maxTokensPerSession = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_MAX_TOKENS_PER_SESSION;`；
- 不改 `isOverBudget`/`getUsage`/`recordUsage` 公式与事件 payload；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增预算配置边界测试

在 `packages/kernel/tests/TokenTracker.test.ts` 新增用例：

- 对 `NaN` / `-1` / `Infinity` 分别 `createTokenTracker(budget)`，`recordUsage('tt-budget', 1)` 后断言 `getUsage` 的 `budgetRemaining===99_999`、`isOverBudget===false`（finally resetSession）；
- `createTokenTracker(10)` 记录 10 后 `isOverBudget===true`（合法预算不回归）。

先运行 `cd packages/kernel && bun test tests/TokenTracker.test.ts` 确认 RED。

### Task 2（GREEN）：构造期归一化预算

修改 `TokenTracker` 构造函数按实施原则归一化。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1073`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN/-1/Infinity 回退与合法预算判定；
- 既有非法 token 钳制（#954）/stop→start 恢复用例不回归；
- 不改公开构造签名与默认值 100,000。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方用 Infinity 表达无限预算 | 非有限预算非合法配置；需要无限制应显式使用足够大的有限数值（预算闸门保持可判定有限值） |
| 0 预算 | 有限非负，保留：任何消耗即 `>=0` 超预算，语义明确 |
| 小数预算 | 向下取整为整数 token 上限 |

## 6. 明确不做

- 不修改 `getSummary()` / `resetAll()`；
- 不新增动态调预算 API。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/TokenTracker.ts`：构造期将 maxTokensPerSession 归一化为有限非负整数（非法回退默认 100,000）。
- 回归测试（`packages/kernel/tests/TokenTracker.test.ts`）新增 1 例，覆盖 NaN/-1/Infinity 回退默认与合法预算判定。
- 修复前 RED：NaN 预算下 budgetRemaining 为 NaN（期望 99999）。
- 修复后验证：
  - `cd packages/kernel && bun test`：217 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
