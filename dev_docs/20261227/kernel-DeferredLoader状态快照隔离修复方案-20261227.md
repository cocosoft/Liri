# kernel DeferredLoader 状态快照隔离修复方案

- Issue: [#974](https://github.com/cocosoft/Liri/issues/974) `[bug][kernel] DeferredLoader.getStates 直接暴露内部状态对象，外部修改污染调度状态与 isAllLoaded 判定`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/LazyModuleStrategy.ts`
  - `packages/kernel/tests/deferredLoader.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 修改 `getStates()` 返回对象会改写调度器内部状态 | `getStates()` 返回 `Array.from(this.states.values())`，元素为内部 `DeferredLoadState` 原引用 |
| 可能导致模块被跳过加载 / isAllLoaded 误判 | 内部 `loadModule` 依据 `state.status !== 'pending'` 决定跳过；外部把 status 改为 loaded/error 即破坏状态机 |
| 观测字段（error/startTime/endTime）被污染 | 同上，可变字段直接共享 |

**成功标准**：`getStates()` 返回的每个状态对象为防御性副本；外部修改返回值不影响内部状态机、计数、`isAllLoaded` 与后续加载；正常调度/加载语义不变。

## 2. 实施原则

- 只改 `getStates()` 返回值构造：`Array.from(this.states.values(), (state) => ({ ...state }))`；
- 内部 `states` Map 的写入/读取与 `getPendingCount`/`isAllLoaded` 等逻辑不变；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增状态隔离回归测试

在 `packages/kernel/tests/deferredLoader.test.ts` 新增用例：

1. `loader.schedule(['m-state-copy'], async () => {})` 后同步取 `getStates()`；
2. 修改返回对象 `status='loaded'`、`error=new Error('tampered')`；
3. 再次 `getStates()` 仍为 `status:'pending'`、`error:undefined`；
4. `await waitUntil(() => loader.getLoadedCount() === 1)` 后状态正常为 `loaded`（未被篡改跳过）。

先运行 `cd packages/kernel && bun test tests/deferredLoader.test.ts` 确认 RED。

### Task 2（GREEN）：返回状态浅拷贝

修改 `getStates()` 返回 `{ ...state }` 副本。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #974`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 state 对象外部污染与模块仍正常加载；
- 既有 isAllLoaded/profile/batchSize 用例不回归；
- 不改 `DeferredLoadState` 字段定义与调度接口。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖 `getStates()` 返回对象引用相等 | 文档定位为状态查询/诊断输出，调用方只读取字段；返回快照符合只读查询语义 |
| error 为 Error 对象仍共享内部引用 | 顶层浅拷贝已隔离 status/error 字段重赋值；本仓错误对象写入后不再原地修改，若需更强隔离可后续深拷贝 |
| 性能 | 状态数量有限（延迟模块数），克隆成本可忽略 |

## 6. 明确不做

- 不改 `schedule`/`loadModule`/`isAllLoaded` 算法；
- 不修改 `getLoadedCount`/`getErrorCount`/`getPendingCount`。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/LazyModuleStrategy.ts`：`getStates()` 返回状态对象浅拷贝。
- 回归测试（`packages/kernel/tests/deferredLoader.test.ts`）新增 1 例，覆盖外部修改返回状态不污染内部且模块正常加载。
- 修复前 RED：修改返回状态后内部 `status` 变为 `loaded`。
- 修复后验证：
  - `cd packages/kernel && bun test`：204 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
