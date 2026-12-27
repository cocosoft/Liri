# kernel TokenTracker 非法 token 钳制修复方案

- Issue: [#954](https://github.com/cocosoft/Liri/issues/954) `[bug][kernel] TokenTracker 记账未钳制负值/NaN/Infinity token，可绕过预算并污染统计`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/TokenTracker.ts`
  - `packages/kernel/tests/TokenTracker.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 负 token 减少累计、增加 budgetRemaining，可绕过预算 | `recordUsage` / COST_RECORDED / TOKEN_USAGE 直接累加原始数值，未校验 |
| `NaN` 使 session 累计变 NaN、`isOverBudget` 恒 false | 同上；`NaN >= max` 为 false |
| `±Infinity` 产生 Infinity / -Infinity 预算剩余 | 同上 |
| 与 core `pricing.safeTokens` 安全钳制不变量不一致 | TokenTracker 未复用统一清洗函数 |

**成功标准**：所有 token 输入（recordUsage 参数、COST_RECORDED 事件字段、TOKEN_USAGE 监听 payload）经 `safeTokens()` 归一化（负值/NaN/±Infinity → 0）；正常正数/0 累计、事件 payload 结构、重启恢复与 stop 清理语义不变。

## 2. 实施原则

- 从 `../pricing.js` 导入 `safeTokens`（core 内复用，避免第二份清洗实现）；
- `recordUsage`：`safeTokens(tokens)`、`inputTokens`/`outputTokens` 存在时 `safeTokens(...)`；
- `subscribeToCostEvents`：事件 input/output 先经 `safeTokens` 再累加；
- `startTracking` 的 TOKEN_USAGE 监听：`totalTokens` 与 `breakdown` 数值经 `safeTokens`；
- 不改 `getUsage`/`isOverBudget` 计算式与 `maxTokensPerSession` 默认值。

## 3. 任务分解

### Task 1（RED）：新增非法 token 回归测试

在 `packages/kernel/tests/TokenTracker.test.ts` 新增用例：

1. 预算 100，`recordUsage('tt-invalid', -50, -10, -5)` ⇒ `getUsage` total/input/output 均为 0、budgetRemaining 100；
2. 继续 `recordUsage('tt-invalid', NaN, Infinity, -5)` ⇒ 仍 total/input/output 0、budgetRemaining 100，`isOverBudget` false（非 NaN 污染）；
3. 新 tracker 订阅 COST_RECORDED，发布 `{ inputTokens: -10, outputTokens: 5, sessionId:'tt-invalid-cost' }` ⇒ total=5、input=0、output=5、budgetRemaining=95；测试结束 stopTracking/resetSession 清理。

先运行 `cd packages/kernel && bun test tests/TokenTracker.test.ts` 确认 RED。

### Task 2（GREEN）：统一 safeTokens 清洗

按实施原则修改 `TokenTracker.ts` 三个输入入口。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #954`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖负值、NaN、Infinity、COST_RECORDED 异常事件；
- 既有正常累计/stop→start 恢复用例不回归；
- 不改事件名、payload 字段与 getSummary/getUsage 返回结构。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 合法 0 token 记账 | `safeTokens(0)=0`，正常累加 0 语义不变 |
| 极大有限 token | `safeTokens` 保留有限非负数（只拒绝非有限/负数） |
| 跨模块导入 pricing | pricing 为零依赖叶子，core/events → core/pricing 相对路径合法；类型检查验证 |

## 6. 明确不做

- 不改 `maxTokensPerSession` 构造参数允许范围与预算判定阈值；
- 不修改 `pricing.safeTokens` 实现。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/TokenTracker.ts`：三处 token 输入（recordUsage / COST_RECORDED / TOKEN_USAGE 监听）统一经 `safeTokens()` 钳制。
- 回归测试（`packages/kernel/tests/TokenTracker.test.ts`）新增 1 例，覆盖负值/NaN/Infinity/COST_RECORDED 异常。
- 修复前 RED：`recordUsage('s',-50)` total=-50、budgetRemaining=150；NaN 后 isOverBudget=false 且 total=NaN。
- 修复后验证：
  - `cd packages/kernel && bun test`：202 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
