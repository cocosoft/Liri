# kernel SimpleMutex 排队获锁时间重置修复方案

- Issue: [#705](https://github.com/cocosoft/Liri/issues/705) `[bug][kernel] SimpleMutex 排队等待者获锁时未重置 createdAt，getHeldDurationMs 返回包含前一个持有者的错误时长`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/SimpleMutex.ts`
  - `packages/kernel/tests/SimpleMutex.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 排队等待者获锁后 `getHeldDurationMs()` 包含前一个持有者/排队等待时长 | `createdAt = Date.now()` 只在无锁立即获取分支设置；`release()` 经 `onAcquired` 移交锁给排队者时未重置 |
| 持锁时长诊断/在飞守卫失真 | 同上，`createdAt` 仍为前一个持有者的 acquire 时间 |

**成功标准**：排队等待者被移交锁时 `createdAt` 更新为其实际获锁时刻；`getHeldDurationMs()` 从 0 起算本次持有；无锁立即 acquire、`run()`、超时移出队列、`release` 清锁等既有语义不变。

## 2. 实施原则

- 仅在排队等待者 `onAcquired` 回调中、`resolve()` 前设置 `this.createdAt = Date.now()`；无锁立即获取路径保持既有逻辑。
- 不改锁队列/超时/释放结构。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增可控时钟回归测试

新增 `packages/kernel/tests/SimpleMutex.test.ts`（使用假 `Date.now`，finally 恢复）：

1. 第一次 `acquire()`（createdAt=1000）；时钟推进到 1100 后发起第二次 `acquire()` 进入队列；
2. 时钟推进到 1500，`release()` 移交锁，await 第二次 `acquire()`；
3. 断言 `isLocked()===true`、`getHeldDurationMs()===0`（修复前为 500）；
4. 时钟推进到 1600，断言 `getHeldDurationMs()===100`（修复前为 600）；
5. `release()` 后 `isLocked()===false`、`getHeldDurationMs()===0`。

先运行 `cd packages/kernel && bun test tests/SimpleMutex.test.ts` 确认 RED。

### Task 2（GREEN）：移交锁时重置持有开始时间

修改 `SimpleMutex.ts` 的 `onAcquired`：

```ts
const onAcquired = () => {
  clearTimeout(timer);
  this.createdAt = Date.now();
  resolve();
};
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #705`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖排队移交后的持有时间从 0 起算；
- 既有 SimpleMutex 在 app 的 SQLite 锁使用不回归（单测验证 acquire/release 语义）；
- 不改 `isLocked()`、`release()` 与超时清理逻辑。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 等待者超时后 `onAcquired` 是否仍会执行？ | 超时先移出队列并 reject，不再被 release 选中；`clearTimeout` 防止迟到定时器；本次不改动该逻辑 |
| 多等待者连续移交 | 每次 `onAcquired` 都重置 `createdAt`，各自持有时间准确 |

## 6. 明确不做

- 不实现可重入锁、公平性调度或持有时间统计聚合；
- 不修改 `SimpleMutex.DEFAULT_TIMEOUT_MS` 与超时错误文案。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/SimpleMutex.ts`：排队等待者 `onAcquired` 时重置 `createdAt = Date.now()`。
- 回归测试（`packages/kernel/tests/SimpleMutex.test.ts`）新增 1 例，覆盖排队移交后的持有时间从 0 起算与释放后归零。
- 修复前 RED：移交后 `getHeldDurationMs()` 返回 500（期望 0）。
- 修复后验证：
  - `cd packages/kernel && bun test`：186 pass / 0 fail（25 files）
  - `cd packages/kernel && bun run typecheck`：通过
