# kernel DeferredLoader batchSize 边界修复方案

- Issue: [#924](https://github.com/cocosoft/Liri/issues/924) `[bug][kernel] DeferredLoader.schedule 接受 batchSize<=0/NaN 时进入空转 setImmediate 死循环，延迟模块永不加载`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/LazyModuleStrategy.ts`
  - `packages/kernel/tests/deferredLoader.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `batchSize=0`/负数/NaN 时无限空转 `setImmediate` | `schedule()` 未校验 batchSize；`slice(start, start+batchSize)` 为空且 `startIndex + batchSize` 不前进/变 NaN，`scheduleNextBatch` 不断重排下一批 |
| 延迟模块永远不加载 | 空批次 `Promise.all([])` 直接完成并继续递归调度空批 |
| CPU 空转 / 事件循环被占满 | 同上，每轮都排入新的 setImmediate |

**成功标准**：`batchSize` 非有限或 `<1` 时安全归一为 1；正常正整数（按 `Math.floor`）保持批次并发行为；空批次死循环不再出现，至少推进 1 个模块索引。

## 2. 实施原则

- `schedule()` 入口：`const effectiveBatchSize = Number.isFinite(batchSize) && batchSize >= 1 ? Math.floor(batchSize) : 1;`；
- `scheduleNextBatch` 使用归一化后的 `effectiveBatchSize`；
- 不改 `loadModule` 状态机、`getPendingCount`/`isAllLoaded` 语义。

## 3. 任务分解

### Task 1（RED）：新增 batchSize 边界回归测试

在 `packages/kernel/tests/deferredLoader.test.ts` 新增用例：

- stash `globalThis.setImmediate`，替换为收集回调的 stub（不真正调度），`finally` 恢复；
- `new DeferredLoader().schedule(['m1-batch-zero'], fn, 0)`；
- 手动推进最多 5 个排队回调；
- 断言 `fn` 调用 1 次、`getLoadedCount()===1`、状态 `loaded`、`queued.length===0`（修复前 called=0 且队列仍有回调）。

先运行 `cd packages/kernel && bun test tests/deferredLoader.test.ts` 确认 RED。

### Task 2（GREEN）：归一化 batchSize

修改 `LazyModuleStrategy.ts` 的 `schedule()` 入口并传递 `effectiveBatchSize`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #924`），关闭 Issue。

## 4. 质量保证

- 新增用例使用 stub 安全覆盖原本会死循环的边界；
- 既有 isAllLoaded / 失败 profile 收尾用例不回归；
- 正常 batchSize 默认 3 与显式正数语义不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 Infinity 期望无限大并发 | 归一为 1 安全有界；批次仅用于后台加载，1 仍保证最终全部加载 |
| 非整数 batchSize（如 2.5） | `Math.floor` 得 2，与切片索引推进语义一致 |
| 测试 stub 污染其他用例 | try/finally 恢复 `globalThis.setImmediate`，回调队列不真正调度 |

## 6. 明确不做

- 不新增批次进度事件或取消 API；
- 不改延迟模块加载失败后的重试策略。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/LazyModuleStrategy.ts`：`schedule()` 归一化 `batchSize`（有限且 >=1 向下取整，否则 1）后传给 `scheduleNextBatch`。
- 回归测试（`packages/kernel/tests/deferredLoader.test.ts`）新增 1 例，使用 setImmediate stub 验证 batchSize=0 时模块正常加载且无空转回调残留。
- 修复前 RED：called=0、loadedCount=0 且队列仍残留回调。
- 修复后验证：
  - `cd packages/kernel && bun test`：196 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
