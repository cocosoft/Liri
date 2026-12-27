# kernel EventBus.waterfall 超时终止后续链修复方案

- Issue: [#552](https://github.com/cocosoft/Liri/issues/552) `[bug][kernel] EventBus.waterfall 超时后未终止底层链，迟到 handler 仍调用 next 执行后续处理器`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBus.ts`
  - `packages/kernel/tests/EventBusWaterfall.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 超时返回/拒收后，后续 handler 仍被执行 | `timeoutMs` 仅用 `Promise.race` 让外层提前结束，底层 `run()`/`next()` 链没有取消状态；迟到 handler 调用 `next()` 仍继续 `run(index + 1)` |
| fail-open 超时后迟到 handler 抛错会再次推进后续链 | catch 分支 `return run(index + 1, current)` 未检查是否已超时 |
| 超时后 `activeWaterfalls` 标记已删除，迟到链与新调用并发交错 | `finally` 随外层结束执行，但底层 promise 仍在运行 |

**成功标准**：配置 `timeoutMs` 且超时后（无论 fail-open 降级返回原值还是 fail-closed 抛错），正在执行的 handler 迟到调用 `next()` 或抛错都不得再执行后续 handler；未超时链、短路、异常降级、重入与既有超时语义保持不变。

## 2. 实施原则

- 在 `waterfall()` 作用域内引入 `timedOut` 标志，定时器触发时置位；`run()` 入口和 `next()` 首部检查该标志，超时后不再推进后续链。
- 不改公开签名、Promise.race 超时错误文案与既有排序/重入/fail-closed 语义。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

在 `packages/kernel/tests/EventBusWaterfall.test.ts` 新增测试（复用既有 `sleep`）：

1. **fail-open 超时**：handler1 等待 40ms 后调用 `next`；handler2 记录 `secondRan`。`waterfall(..., { failClosed:false, timeoutMs:5 })` 返回原值后等待 60ms，断言 handler2 未执行；
2. **fail-closed 超时**：同一构造下 `waterfall(..., { failClosed:true, timeoutMs:5 })` 拒绝后等待 60ms，断言 handler2 未执行。

先运行 `cd packages/kernel && bun test tests/EventBusWaterfall.test.ts` 确认 RED。

### Task 2（GREEN）：超时后停止推进后续链

修改 `EventBus.waterfall()`：

- 声明 `let timedOut = false;`（位于 `try` 内、`timeoutPromise` 闭包可见范围）；
- 超时定时器回调先 `timedOut = true` 再 reject；
- `run()` 开头：`if (timedOut) return current;`；
- `next()` 开头：`if (timedOut) return Promise.resolve(current);`（或等价不调度后续链的逻辑）；
- fail-open catch 分支：`if (timedOut) return current;` 后再决定是否 `run(index + 1, current)`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #552`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 fail-open / fail-closed 超时后迟到 `next` 不推进；
- 既有正常链、优先级、短路、fail-open 异常降级、fail-closed 异常、超时降级/拒绝、重入、取消订阅、publish 隔离测试不回归；
- 不改 `publish` / `publishAndWait` / `onWaterfall` 行为。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 超时后 handler 仍在后台运行（无法强制中止 Promise） | 本次保证不再执行后续链/副作用；后台 handler 自身逻辑仍会结束，但其 `next` 为空操作 |
| `next()` 超时后返回 resolved 值而非 reject | handler 通常 `return next(...)`；超时后上层结果已被 Promise.race 决定，迟到返回值不会再改变调用方结果，避免产生 unhandled rejection |
| 未配置 timeoutMs | `timedOut` 恒 false，行为逐字不变 |

## 6. 明确不做

- 不引入 AbortSignal 取消 API（超出本次最小修复范围）；
- 不改 `activeWaterfalls` 重入标记的生命周期（其随外层 waterfall 结束释放的既有语义保持不变）。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBus.ts`：`waterfall()` 新增 `timedOut` 标志，超时后 `run()`/`next()`/fail-open catch 均不再推进后续处理器。
- 回归测试（`packages/kernel/tests/EventBusWaterfall.test.ts`）新增 2 例：fail-open 超时与 fail-closed 超时后迟到 handler 不再执行后续链。
- 修复前 RED：两例等待后 `secondRan` 均为 `true`。
- 修复后验证：
  - `cd packages/kernel && bun test`：167 pass / 0 fail（20 files）
  - `cd packages/kernel && bun run typecheck`：通过
