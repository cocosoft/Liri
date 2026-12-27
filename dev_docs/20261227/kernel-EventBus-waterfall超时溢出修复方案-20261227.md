# kernel EventBus.waterfall 超时值溢出修复方案

- Issue: [#926](https://github.com/cocosoft/Liri/issues/926) `[bug][kernel] EventBus.waterfall timeoutMs=Infinity/超大值被 setTimeout 溢出钳制为 1ms，立即误超时`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBus.ts`
  - `packages/kernel/tests/EventBusWaterfall.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `timeoutMs: Infinity` 约 1ms 后立即误超时 | 超时启用条件仅 `typeof timeoutMs === 'number' && timeoutMs > 0`；Node/Bun `setTimeout` 超过 32 位上限时溢出钳为 1ms 并告警 |
| 超大有限超时（如 `Number.MAX_SAFE_INTEGER`）同样立即超时 | `setTimeout` 延时上限 `2_147_483_647` ms，未钳制/跳过 |
| 控制台 `TimeoutOverflowWarning` 噪声 | 同上 |

**成功标准**：`Infinity` / NaN 视为无超时（等待 handler 正常完成）；超过 `2_147_483_647` 的有限值钳制到该上限；正常正有限超时（fail-open 降级原值 / fail-closed reject）与超时后终止后续链语义不变，错误文案显示有效超时值。

## 2. 实施原则

- 模块常量 `MAX_TIMER_DELAY_MS = 2_147_483_647`；
- `effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMER_DELAY_MS) : undefined`；
- `if (effectiveTimeoutMs !== undefined)` 才创建 timeoutPromise/setTimeout；错误文案与定时器使用 effectiveTimeoutMs；
- 不改 handler 链/重入/终止逻辑。

## 3. 任务分解

### Task 1（RED）：新增大超时回归测试

在 `packages/kernel/tests/EventBusWaterfall.test.ts` 新增：

1. handler `await sleep(20)` 后 `next(`${value}!`)`；`waterfall(..., { timeoutMs: Infinity, failClosed: true })` ⇒ resolve `'v!'` 且 handler 完成（修复前约 1ms 即 reject）；
2. `timeoutMs: Number.MAX_SAFE_INTEGER` + 同步 handler ⇒ resolve 结果（修复前同样立即超时）。

先运行 `cd packages/kernel && bun test tests/EventBusWaterfall.test.ts` 确认 RED。

### Task 2（GREEN）：归一化有效超时

修改 `EventBus.ts` 引入 `MAX_TIMER_DELAY_MS` 并按上述规则计算 `effectiveTimeoutMs`，定时器与错误文案使用有效值。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #926`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 Infinity 与超大有限值不误超时；
- 既有 5ms 超时 fail-closed/fail-open、超时后终止后续链、禁用/重入/短路用例不回归；
- 不改变 `EventBus` 其它方法。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方期望 Infinity 立即超时 | 非合理语义；Infinity 通常表示无超时，且原行为是溢出导致 1ms 的 bug |
| 超长有限值被钳到 ~24.8 天 | 超过 32 位定时器上限；钳制到最大可表示延时，避免立即误超时并保留有界定时器 |
| NaN/0/负数 | 继续视为不启用超时（NaN 原先即不启用） |

## 6. 明确不做

- 不引入基于 Performance 时钟的轮询超时实现；
- 不修改 handler 超时后迟到 `next` 的终止逻辑。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBus.ts`：超时启用条件限定为有限正数，`Infinity`/NaN 不启用；超过 `2_147_483_647` 钳制到上限并使用有效值。
- 回归测试（`packages/kernel/tests/EventBusWaterfall.test.ts`）新增 1 例，覆盖 Infinity 与 MAX_SAFE_INTEGER 超时。
- 修复前 RED：Infinity 用例约 1ms 即 throw timed out。
- 修复后验证：
  - `cd packages/kernel && bun test`：197 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
