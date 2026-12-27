# kernel OrchestrationMetrics 非有限延迟修复方案

- Issue: [#1059](https://github.com/cocosoft/Liri/issues/1059) `[bug][kernel] OrchestrationMetrics.recordEvent 接受 Infinity latency，污染 P50/P95/avg 为 Infinity`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/OrchestrationMetrics.ts`
  - `packages/kernel/tests/OrchestrationMetrics.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `latencyMs: Infinity` 被纳入样本，avg/p50/p95 为 Infinity | 条件仅 `latencyMs >= 0`，未检查 `Number.isFinite` |
| OTel histogram 上报 Infinity | 同一条件分支调用 `recordHistogram` |
| `pushLatency()` 对非有限值缺少守卫 | 仅 `if (latencyMs < 0) return;`（NaN 也会通过） |
| 与负数/NaN 被跳过行为不一致 | NaN 因 `NaN >= 0` false 被跳过；Infinity 被接受 |

**成功标准**：`recordEvent`/`pushLatency` 仅接受有限非负延迟样本；`Infinity`/`NaN`/负数均跳过样本但事件仍正常计数；avg/p50/p95 与 OTel histogram 保持有限；事件计数、维度聚合与配对派生逻辑不变。

## 2. 实施原则

- `recordEvent`：`if (latencyMs !== undefined && Number.isFinite(latencyMs) && latencyMs >= 0)`（含 OTel 分支复用同一条件）；
- `pushLatency`：`if (!Number.isFinite(latencyMs) || latencyMs < 0) return;`；
- 不改 `entry.count++`、维度聚合、`getStats()` 公式；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增延迟有限性回归测试

在 `packages/kernel/tests/OrchestrationMetrics.test.ts` 新增 describe：

- `createOrchestrationMetrics()` 对同一 event 依次 `recordEvent`：`Infinity`、`10`、`NaN`、`-5`；
- `getEventStats` 断言 `count===4`、`avg===10`、`p50===10`、`p95===10`、avg 有限。

先运行 `cd packages/kernel && bun test tests/OrchestrationMetrics.test.ts` 确认 RED。

### Task 2（GREEN）：有限性守卫

修改 `OrchestrationMetrics.ts` 的 `recordEvent()` 与 `pushLatency()` 条件。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1059`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 Infinity/NaN/负值跳过与有限值统计；
- 既有配对派生 P50/OTel 直方图/维度统计用例不回归；
- 不改事件类型与快照结构。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖 Infinity 表达超大延迟 | Infinity 会永久污染统计（avg/p95 无法恢复直到窗口滑出）；应使用有限数值 |
| NaN/负数延迟 | 继续跳过延迟样本，事件计数不变 |
| 计数语义 | `entry.count++` 仍在守卫前，异常延迟不丢失事件总数 |

## 6. 明确不做

- 不修改 `getStats()` 分位数索引算法；
- 不修改事件配对器 `OrchestrationEventPairer`。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/OrchestrationMetrics.ts`：recordEvent 要求 `Number.isFinite` 且 `>=0`；pushLatency 同样守卫。
- 回归测试（`packages/kernel/tests/OrchestrationMetrics.test.ts`）新增 1 例，覆盖 Infinity/NaN/负值跳过与有限值统计。
- 修复前 RED：avg/p50/p95 为 Infinity。
- 修复后验证：
  - `cd packages/kernel && bun test`：215 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
