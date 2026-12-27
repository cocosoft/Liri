# kernel SessionCache cleanupIntervalMs 边界修复方案

- Issue: [#1064](https://github.com/cocosoft/Liri/issues/1064) `[bug][kernel] SessionCache cleanupIntervalMs 为 NaN/0/负数时 startCleanup 创建 1ms 高频清理定时器`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/cache/SessionCache.ts`
  - `packages/kernel/tests/SessionCache.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `cleanupIntervalMs: NaN` 创建隐式 1ms 高频清理定时器 | 构造期直接保存原始值；`setInterval(fn, NaN)` 被运行时归一为约 1ms（并可能告警） |
| `cleanupIntervalMs: 0/负数` 同样 1ms 空转 | 未校验非正延时，仍传给 setInterval |
| 与 maxEntriesPerSession/ttlMs 归一化边界不一致 | cleanupIntervalMs 未参与归一化 |

**成功标准**：`cleanupIntervalMs` 构造期归一化为正有限整数（有限且 >0 向下取整、至少 1；NaN/0/负数/非有限回退默认 60000）；`startCleanup`/`stopCleanup` 幂等、unref 与 evictExpired 语义不变；容量/TTL 行为不变。

## 2. 实施原则

- 构造期：`const rawCleanup = options.cleanupIntervalMs ?? DEFAULT_CLEANUP_INTERVAL; cleanupIntervalMs: Number.isFinite(rawCleanup) && rawCleanup > 0 ? Math.max(1, Math.floor(rawCleanup)) : DEFAULT_CLEANUP_INTERVAL`；
- 不改 `startCleanup`/`stopCleanup`/`evictExpired` 逻辑；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 cleanupIntervalMs 边界回归测试

在 `packages/kernel/tests/SessionCache.test.ts` 新增用例：

- stub `globalThis.setInterval` 捕获 delay 并返回带 `unref()` 的假定时器；stub `clearInterval` 空操作；`finally` 恢复两者；
- `cleanupIntervalMs: Number.NaN` 与 `0` 的 cache 调用 `startCleanup()`，断言 capturedDelay 为 `60000`；
- `cleanupIntervalMs: 5000.9` 的 cache 调用 `startCleanup()`，断言 capturedDelay 为 `5000`；
- 调用 `stopCleanup()` 清理各实例。

先运行 `cd packages/kernel && bun test tests/SessionCache.test.ts` 确认 RED。

### Task 2（GREEN）：归一化 cleanupIntervalMs

修改 `SessionCache` 构造期按实施原则归一化。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1064`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN/0 回退默认与小数向下取整；
- 既有容量/TTL NaN/undefined 命中用例不回归；
- 不改公开签名与默认 60000 语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 0 期望禁用清理 | 禁用清理应不调用 startCleanup；当前 0 会创建 1ms 高频定时器，回退默认更安全 |
| 传小数间隔 | 向下取整且至少 1ms，与整数毫秒语义一致 |
| 测试 stub 全局定时器 | 同步执行 + try/finally 恢复 setInterval/clearInterval，停止假定时器 |

## 6. 明确不做

- 不修改 TtlCache（无自动清理定时器）；
- 不调整 evictExpired 的过期判定条件。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/cache/SessionCache.ts`：构造期将 cleanupIntervalMs 归一化为正有限整数，非法/非正值回退默认 60000。
- 回归测试（`packages/kernel/tests/SessionCache.test.ts`）新增 1 例，覆盖 NaN/0 回退与小数取整。
- 修复前 RED：NaN 与 0 的 capturedDelay 分别为 NaN 与 0（运行时均为 1ms 高频）。
- 修复后验证：
  - `cd packages/kernel && bun test`：216 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
