# kernel DeferredLoader.isAllLoaded 判定修复方案

- Issue: [#535](https://github.com/cocosoft/Liri/issues/535) `[bug][kernel] DeferredLoader.isAllLoaded 只检查 pending 数量，加载中或存在失败模块时仍返回 true`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/LazyModuleStrategy.ts`
  - `packages/kernel/tests/deferredLoader.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 模块处于 `loading` 时 `isAllLoaded()` 提前返回 `true` | 仅判断 `getPendingCount() === 0`；`loadModule` 把状态从 `pending` 改为 `loading` 后 pending 归零 |
| 存在 `error` 模块时仍返回 `true`（掩盖失败） | `error` 状态同样不计入 pending；`errorCount > 0` 不参与判断 |
| 监控/自检误报全部加载完成 | `PerformanceMonitor` 消费 `allLoaded` 字段，被上述错误状态误导 |

**成功标准**：`isAllLoaded()` 仅在已调度且所有状态均为 `loaded` 时返回 `true`；`loading`、`error`、`pending` 任一存在均为 `false`；空列表 `schedule([])` 保持 `true`。

## 2. 实施原则

- 只修改 `DeferredLoader.isAllLoaded()` 判定，不改调度/批次/计数行为。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/deferredLoader.test.ts`：

1. 用受控 Promise 门控 `initializeFn`，等待首个 `setImmediate` 后确认状态为 `loading`、`isAllLoaded()` 为 `false`；放行并等加载完成后为 `true`；
2. `initializeFn` 抛错（`errorCount=1`）后 `isAllLoaded()` 为 `false`；
3. `schedule([])` 后 `isAllLoaded()` 为 `true`（保持空列表语义）。

先运行 `cd packages/kernel && bun test tests/deferredLoader.test.ts` 确认 RED。

### Task 2（GREEN）：按状态判断全部加载

修改 `DeferredLoader.isAllLoaded()`：

```ts
isAllLoaded(): boolean {
  return (
    this.scheduled &&
    this.getStates().every((state) => state.status === 'loaded')
  );
}
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #535`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 `loading` 未完成、失败 `error`、空列表三种情形；
- 内核既有 160 条测试不回归；
- 不改 `schedule`/`getPendingCount`/`loadModule` 的既有计数语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 消费方把「无 pending」视为全部完成 | 正确语义应为「全部成功加载完成」；`getErrorCount` 提供失败计数，`Error` 后返回 false 符合监控告警预期 |
| 空 `deferredIds` 场景 | `every` 对空数组为 true，配合 `scheduled` 保持原来 `schedule([]) → true` 行为 |

## 6. 明确不做

- 不修复 `loadModule` 失败路径缺少 `profilePhaseEnd` 的问题（另行跟踪）；
- 不修改 `schedule` 批次参数校验与 `PerformanceMonitor` 消费方。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/LazyModuleStrategy.ts`：`isAllLoaded()` 改为 `this.scheduled && this.getStates().every(s => s.status === 'loaded')`。
- 回归测试（`packages/kernel/tests/deferredLoader.test.ts`）新增 3 例：`loading` 阶段 false/完成后 true、失败后 false、空列表 true。
- 修复前 RED：`loading` 与 `error` 两例返回 `true`（期望 `false`）。
- 修复后验证：
  - `cd packages/kernel && bun test`：163 pass / 0 fail（20 files）
  - `cd packages/kernel && bun run typecheck`：通过
