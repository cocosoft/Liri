# kernel LazyModuleLoader 重置在途加载修复方案

- Issue: [#558](https://github.com/cocosoft/Liri/issues/558) `[bug][kernel] LazyModuleLoader.reset() 不使在途异步加载失效，旧 factory 结果会回写缓存覆盖新实例`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/utils/LazyModuleLoader.ts`
  - `packages/kernel/tests/LazyModuleLoader.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| reset 后在途加载 resolve 仍回填 `instance` | `get()` 的异步闭包无条件执行 `this.instance = instance`，无代际/取消校验 |
| reset 后立即新 `get()`，旧加载迟到会覆盖新实例 | 旧加载与新加载共享同一 `this.instance`；旧加载还执行 `finally` 无条件清空 `loading/loadPromise`，可能破坏新加载的单飞状态 |
| `isLoaded()`/`getSync()` 返回已 reset 的陈旧实例 | 同上，旧结果写入缓存 |

**成功标准**：`reset()` 使所有在途加载失效；旧加载的 resolve/reject 不回填 `instance`，也不清理新加载的 `loading/loadPromise`；reset 后未重新 `get()` 时 `isLoaded()` 为 false、`getSync()` 抛未加载错误；未 reset 时并发 `get()` 仍单飞执行一次 factory。

## 2. 实施原则

- 引入代际号 `generation` 作为「加载归属」判据：reset 递增，加载闭包捕获启动时代际号，仅匹配时写入结果/清理状态。
- 不改 `get()` / `getSync()` / `loadSync()` / `isLoaded()` 公开签名与同步加载语义。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/LazyModuleLoader.test.ts`（用受控 Promise 延迟 factory）：

1. **在途 reset 后未重新 get**：旧加载 resolve 后 `isLoaded()` 仍为 `false`，下次 `get()` 重新调用 factory（calls=2）并返回新结果；
2. **在途 reset 后立即再次 get**：先 resolve 新加载 B，再 resolve 旧加载 A；`p2` 得 B、旧 `p1` 仍得 A，但 `getSync()`/再次 `get()` 返回 B 且 calls 保持 2（旧加载不覆盖/不破坏单飞）；
3. **未 reset 并发 get**：两次 `get()` 只调用一次 factory，均 resolve 同一实例。

先运行 `cd packages/kernel && bun test tests/LazyModuleLoader.test.ts` 确认 RED。

### Task 2（GREEN）：代际号隔离在途加载

修改 `LazyModuleLoader`：

- 增加 `private generation = 0;`；
- `get()` 启动加载前捕获 `const loadGeneration = this.generation`；
- 工厂 resolve 后仅当 `this.generation === loadGeneration` 才 `this.instance = instance`；
- `finally` 中仅当代际号匹配时清空 `this.loading = false; this.loadPromise = null;`；
- `reset()` 中 `this.generation++` 后再清空 `instance/loading/loadPromise`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #558`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖在途 reset 无新 get、reset 后立即新 get、未 reset 并发单飞；
- 内核既有 167 条测试不回归（含 `app` 对 `LazyModuleLoader.loadSync` 的既有测试不受影响）；
- 不修改 `loadSync` 的同步/并发抛错语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧加载的调用方仍拿到旧结果 | 调用方持有的 `p1` 本就应 resolve 其加载结果；代际校验只保证不污染 loader 内部状态/后续调用方 |
| reset 后旧加载 reject | 旧 promise 仍向原调用方 reject（不吞错）；不打乱当前代际状态 |
| generation 溢出 | JS number 安全整数范围足够，极端情况下可忽略 |

## 6. 明确不做

- 不新增取消在途 factory 的 AbortSignal 机制；
- 不改 `LazyModuleLoader` 的同步 `loadSync()` 流程。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/utils/LazyModuleLoader.ts`：新增 `generation` 代际号，`reset()` 递增；`get()` 仅在同代际时写入 `instance` 并清理 `loading/loadPromise`。
- 回归测试（`packages/kernel/tests/LazyModuleLoader.test.ts`）新增 3 例：在途 reset 不污染、reset 后新加载不被旧结果覆盖、并发单飞不回归。
- 修复前 RED：前两例失败（旧结果回填/覆盖）；第三例通过。
- 修复后验证：
  - `cd packages/kernel && bun test`：170 pass / 0 fail（21 files）
  - `cd packages/kernel && bun run typecheck`：通过
