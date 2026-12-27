# kernel ErrorHandler 重试与重抛顺序修复方案

- Issue: [#576](https://github.com/cocosoft/Liri/issues/576) `[bug][kernel] ErrorHandler 的 retry 策略在 rethrow=true 时被提前抛出短路，maxRetries 不生效且尾部重抛分支不可达`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/utils/ErrorHandler.ts`
  - `packages/kernel/tests/ErrorHandler.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `recoveryStrategy:'retry'` + `rethrow:true` 只尝试一次 | catch 中 `if (rethrow) throw e;` 位于 retry 分支之前，首次失败立即抛出 |
| 尾部「达到最大重试次数」的 rethrow 分支不可达 | 同上，重试继续路径永远到不了循环之后；重试耗尽时也被提前 rethrow 短路 |
| `handleSync` / `handleAsync` 行为不一致于设计意图 | 两处 catch 使用相同的错误顺序 |

**成功标准**：retry + rethrow 时先按 `maxRetries` 重试（最多 `maxRetries + 1` 次尝试），成功则返回结果；重试耗尽后抛出**最后一次**错误；非 retry 策略（fallback/ignore）且 rethrow=true 保持立即抛出；中止错误仍不重试。

## 2. 实施原则

- 仅调整 `handleSync` / `handleAsync` 的 catch 分支顺序：中止 → onError/日志 → retry 重试 → rethrow → fallback/ignore 返回。
- 不改公开签名、`ErrorHandlerResult` 结构、重试计数语义与日志调用。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/ErrorHandler.test.ts`：

1. `handleSync` retry+rethrow 在第 3 次成功（`maxRetries:2`）：返回 `{success:true,result:'ok',retries:2}`，调用次数 3；
2. `handleSync` retry+rethrow 全部失败：调用 3 次并抛出最后一次错误 `e3`；
3. `handleAsync` retry+rethrow（`retryInterval:0`）全部失败：调用 3 次并 reject `e3`；
4. `handleSync` fallback（无 rethrow）仍返回 `{success:true,result:fallbackValue,retries:0}`，既有策略不回归。

先运行 `cd packages/kernel && bun test tests/ErrorHandler.test.ts` 确认 RED。

### Task 2（GREEN）：重试优先于重抛

修改两个 catch 分支顺序：

```ts
if (recoveryStrategy === 'retry' && retries < maxRetries) {
  retries++;
  this.logError(`Retrying (${retries}/${maxRetries})...`, e, 'debug');
  // async: await sleep(retryInterval)
  continue;
}

if (rethrow) {
  throw e;
}

if (recoveryStrategy === 'fallback') {
  ...
}
// ignore
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #576`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖同步成功重试、同步耗尽重抛、异步耗尽重抛、fallback 不回归；
- 内核既有 171 条测试不回归（含 ToolExecutionService 消费的 retry `maxRetries` 语义）；
- 中止错误（AbortError）分支保持在 retry 之前，仍不重试。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `fallback` + `rethrow:true` 语义变化 | 重试分支之后、fallback 之前仍执行 rethrow ⇒ 与修复前一致（立即抛错，不被 fallback 吞掉） |
| 依赖 `rethrow:true` 首次失败立即抛出的调用方 | 仅当同时显式要求 `retry` 策略时行为改变为按 `maxRetries` 重试后再抛，符合选项组合语义；未要求 retry 的路径不变 |
| 异步重试的 `retryInterval` 等待 | 保持现有 `await setTimeout` 逻辑，仅调整顺序 |

## 6. 明确不做

- 不修改 `safeSync` / `safeAsync` 便捷方法；
- 不新增错误聚合或 `AggregateError` 语义。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/utils/ErrorHandler.ts`：`handleSync` 与 `handleAsync` 将 retry 重试判断提前到 `rethrow` 之前，重试耗尽后再重抛当前（最后一次）错误。
- 回归测试（`packages/kernel/tests/ErrorHandler.test.ts`）新增 4 例：同步重试成功、同步重试耗尽重抛、异步重试耗尽重抛、fallback 不回归。
- 修复前 RED：retry+rethrow 3 例均只调用 1 次并抛 `e1`。
- 修复后验证：
  - `cd packages/kernel && bun test`：175 pass / 0 fail（22 files）
  - `cd packages/kernel && bun run typecheck`：通过
