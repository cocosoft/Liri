# kernel EventBus.waterfall 并发重入判定修复方案

- Issue: [#595](https://github.com/cocosoft/Liri/issues/595) `[bug][kernel] EventBus.waterfall 用全局 Set 判定重入，并发独立调用同一事件被误判重入并拒绝`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBus.ts`
  - `packages/kernel/tests/EventBusWaterfall.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 并发的独立 `waterfall(event, ...)` 调用被误判重入 | 使用 EventBus 实例级 `activeWaterfalls: Set<string>` 仅按 event 名互斥，不区分「同一异步调用链重入」与「两个独立并发调用」 |
| 生产消费方并发组装系统提示词失败 | `resolveSystemPromptFragments()` 经 `globalEventBus.waterfall('system-prompt:fragment', ..., { failClosed: false })`；误判发生在 fail-open 捕获之前，直接 reject 而非降级 |
| 真正的 handler 内重入检测依赖全局状态 | 任一并发调用结束/开始都会影响其他独立调用 |

**成功标准**：两个独立并发同 event waterfall 均能正常执行并返回各自结果；handler 内（同步或 await 后）再次调用同一 event waterfall 仍抛 `EVENTBUS_WATERFALL_REENTRANT`（不依赖 failClosed）；嵌套不同 event waterfall 允许；取消订阅/超时/短路/异常/fail-closed 等既有语义不变。

## 2. 实施原则

- 使用 `AsyncLocalStorage` 保存**当前异步调用链**的活动 waterfall 标记（替代实例级 `Set`），并发调用各自拥有独立上下文。
- 活动标记为 `{ active: boolean }`，`finally` 置 inactive，允许该链结束后异步延展不再误报，也避免子链共享污染。
- 不改公开 API、错误码与既有失败语义。

## 3. 任务分解

### Task 1（RED）：新增并发回归测试

在 `packages/kernel/tests/EventBusWaterfall.test.ts` 新增用例：

- handler 含 `await sleep(20)`；`Promise.all([bus.waterfall('concurrent', 'a'), bus.waterfall('concurrent', 'b')])`（handler `next(`${value}!`)`）断言结果分别为 `a!`、`b!`；
- 既有重入拒绝用例必须继续通过。

先运行 `cd packages/kernel && bun test tests/EventBusWaterfall.test.ts` 确认 RED。

### Task 2（GREEN）：按异步上下文判定重入

修改 `EventBus.ts`：

- `import { AsyncLocalStorage } from 'node:async_hooks';`
- 用 `private waterfallContext = new AsyncLocalStorage<Map<string, { active: boolean }>>();` 替换 `activeWaterfalls`；
- `waterfall()`：
  - 读取 `const store = this.waterfallContext.getStore();`
  - 若 `store?.get(event)?.active` ⇒ `throw createWaterfallReentrantError(event)`；
  - 创建 `const nextStore = new Map(store ?? []); const marker = { active: true }; nextStore.set(event, marker);`
  - 在 `return this.waterfallContext.run(nextStore, async () => { try { ...原链逻辑... } catch ... finally { marker.active = false; } });` 中执行现有逻辑。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #595`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖异步 handler 并发同 event 均成功；
- 既有重入、优先级、短路、fail-open/closed、超时终止、取消订阅、publish 隔离测试不回归；
- 不改 `onWaterfall` / `unsubscribeAll` 行为。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 嵌套不同 event waterfall | 子上下文继承父条目并新增自身条目，父链结束后子上下文隔离；不同 event 不冲突 |
| handler 结束后遗留的异步回调再次调用同 event | `finally` 将 marker.active 置 false，不再误判重入 |
| 内存 | 每次调用新建 Map（条目数等于嵌套层数）并随调用结束回收，仅 AsyncLocalStorage 正常持有链上下文 |

## 6. 明确不做

- 不改变 `publish` / `publishAndWait` 的监听器集合语义；
- 不引入跨进程/跨实例 waterfall 锁（重入保护仅限同一 EventBus 实例的异步链）。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBus.ts`：以 `AsyncLocalStorage` 按异步调用链记录活动 waterfall，替换实例级 `activeWaterfalls` Set；并发独立调用互不阻塞，同链重入仍抛 `EVENTBUS_WATERFALL_REENTRANT`。
- 回归测试（`packages/kernel/tests/EventBusWaterfall.test.ts`）新增 1 例：异步 handler 下并发两次同 event waterfall 均成功。
- 修复前 RED：`Promise.all` 第二次调用被误判重入 reject。
- 修复后验证：
  - `cd packages/kernel && bun test`：178 pass / 0 fail（22 files）
  - `cd packages/kernel && bun run typecheck`：通过
