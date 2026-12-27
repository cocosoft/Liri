# kernel SimpleMutex 超时值溢出修复方案

- Issue: [#949](https://github.com/cocosoft/Liri/issues/949) `[bug][kernel] SimpleMutex.acquire timeoutMs=Infinity/超大值被 setTimeout 溢出钳制为 1ms，等待者立即误超时`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/SimpleMutex.ts`
  - `packages/kernel/tests/SimpleMutex.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `acquire(Infinity)` 约 1ms 后被误判超时 | `effectiveTimeout = timeoutMs ?? 30000` 原样传给 `setTimeout`；Node/Bun 超 32 位上限溢出钳为 1ms 并告警 |
| 超大有限超时（`Number.MAX_SAFE_INTEGER`）同样立即超时 | 同上，未钳制到定时器上限 |
| 错误文案出现 `after Infinityms` 与告警噪声 | 同上 |

**成功标准**：`Infinity`/`NaN` 超时回落默认 30s（保持防死锁）；超大有限值钳制到 `2_147_483_647` ms；0/负数保留立即超时行为（钳制 0）；正常超时、排队移交、release 语义不变；错误文案与定时器使用有效超时值。

## 2. 实施原则

- 模块常量 `MAX_TIMER_DELAY_MS = 2_147_483_647`；
- `rawTimeout = timeoutMs ?? SimpleMutex.DEFAULT_TIMEOUT_MS`；
- `effectiveTimeout = Number.isFinite(rawTimeout) ? Math.min(Math.max(0, Math.floor(rawTimeout)), MAX_TIMER_DELAY_MS) : SimpleMutex.DEFAULT_TIMEOUT_MS`；
- 定时器与错误文案统一使用有效值。

## 3. 任务分解

### Task 1（RED）：新增大超时回归测试

在 `packages/kernel/tests/SimpleMutex.test.ts` 新增用例：

- 对 `Infinity` 与 `Number.MAX_SAFE_INTEGER` 分别：
  - `await mutex.acquire()` 持锁；
  - `const waiter = mutex.acquire(timeout).then(settled=true, settled=true)`；
  - 等待 20ms 后断言 `settled===false`（不误超时）；
  - `release()` 后 `await waiter` 正常获锁，再 `release()` 释放。

先运行 `cd packages/kernel && bun test tests/SimpleMutex.test.ts` 确认 RED。

### Task 2（GREEN）：归一化有效超时

修改 `SimpleMutex.ts` 的 `acquire()` 按实施原则计算 `effectiveTimeout`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #949`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 Infinity/超大有限值不误超时与正常移交；
- 既有队列移交持有时间重置（#705）用例不回归；
- 不改 `release`/`run`/`isLocked`/`getHeldDurationMs` 逻辑。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方用 Infinity 期望无限等待 | 回落默认 30s 仍远长于普通临界区，并符合 SimpleMutex 防死锁设计（避免永久挂起）；避免 1ms 误超时 |
| `NaN` 超时 | 回落默认 30s，避免 setTimeout 隐式 1ms 与 `after NaNms` |
| 0/负数 | 钳制 0，保持立即超时语义不变 |

## 6. 明确不做

- 不改变队列 FIFO、超时移除自身、不解除他人锁的既有修复；
- 不引入可重入锁/取消信号。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/SimpleMutex.ts`：`acquire` 归一化 `effectiveTimeout`（非有限值回落 30s，超大值钳制 `MAX_TIMER_DELAY_MS`，负数钳制 0）。
- 回归测试（`packages/kernel/tests/SimpleMutex.test.ts`）新增 1 例，覆盖 Infinity 与 MAX_SAFE_INTEGER 不误超时并正常移交。
- 修复前 RED：20ms 内等待者已被误判超时（settled=true）。
- 修复后验证：
  - `cd packages/kernel && bun test`：201 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
