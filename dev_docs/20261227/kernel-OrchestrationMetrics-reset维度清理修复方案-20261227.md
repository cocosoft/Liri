# kernel OrchestrationMetrics reset 维度清理修复方案

- Issue: [#492](https://github.com/cocosoft/Liri/issues/492) `[bug][kernel] OrchestrationMetrics.reset() 未清空 byRole/byCategory/errorCounts，重置后仍返回旧维度统计`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/OrchestrationMetrics.ts`
  - `packages/kernel/tests/OrchestrationMetrics.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `reset()` 后 `getStats().byRole` / `byCategory` 仍包含旧数据 | `reset()` 只清空 `stats`、调用 `pairer.reset()`、重置 `startTime`，遗漏 `roleCounts` / `categoryCounts` 两个维度 Map |
| `errorCounts` 跨 reset 累积 | 同上，遗漏 `errorCounts.clear()` |
| reset 前后快照自相矛盾 | `totalEvents`/`events` 来自已清空的 `stats`，而 `byRole`/`byCategory` 来自未清空的维度 Map |

**成功标准**：`reset()` 后 `getStats()` 返回空 `events`、`totalEvents=0`、`byRole={}`、`byCategory={}`；重置后新事件可正常重新累计；`errorCounts` 内部表同步清空。

## 2. 实施原则

- 仅补全 `reset()` 的清理项，不改统计口径、事件订阅关系与公开 API。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增 reset 维度回归测试

在 `packages/kernel/tests/OrchestrationMetrics.test.ts` 新增用例：

1. 发布带 `agentRole` 的编排事件，确认 `byRole` / `byCategory` 已累计；
2. 调用 `m.reset()`，断言 `totalEvents === 0`、`events` 为空、`byRole` / `byCategory` 均为空对象；
3. 重置后再发布一条事件，断言计数从 1 重新开始（确认 reset 未破坏订阅与后续统计）。

先运行测试确认 RED。

### Task 2（GREEN）：补全 reset 清理

修改 `OrchestrationMetrics.reset()`：

- 保留 `stats.clear()`、`pairer.reset()`、`startTime = Date.now()`；
- 新增 `roleCounts.clear()`、`categoryCounts.clear()`、`errorCounts.clear()`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #492`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖维度表清理与 reset 后重新累计；
- 现有耗时配对、类别派生、byRole 聚合与 reset 清空配对时刻用例不回归；
- 不改动 `OrchestrationMetrics` 公开签名。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 外部消费方依赖 reset 后保留历史维度计数 | `reset()` 文档契约是「重置所有统计数据」，保留旧维度属于缺陷；按契约清理 |
| 重复调用 reset | 各 Map `clear()` 幂等，安全 |

## 6. 明确不做

- 不改动 `recordEvent` / `pushLatency` / `getStats` 的统计口径；
- 不重构 `OrchestrationMetrics` 与其他模块的接线。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/OrchestrationMetrics.ts`：`reset()` 补充清空 `roleCounts`、`categoryCounts`、`errorCounts`。
- 回归测试（`packages/kernel/tests/OrchestrationMetrics.test.ts`）新增 1 例，覆盖 reset 清空 `byRole`/`byCategory`/`events`/`totalEvents` 及 reset 后重新累计。
- 修复前 RED：新增用例失败（reset 后 `byRole`/`byCategory` 残留旧计数）。
- 修复后验证：
  - `cd packages/kernel && bun test`：146 pass / 0 fail（15 files）
  - `cd packages/kernel && bun run typecheck`：通过
