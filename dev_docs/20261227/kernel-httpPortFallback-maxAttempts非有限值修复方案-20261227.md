# kernel startWithPortFallback maxAttempts 非有限值兜底修复方案

- Issue: [#613](https://github.com/cocosoft/Liri/issues/613) `[bug][kernel] startWithPortFallback 在 maxAttempts 为 NaN 时零次尝试并抛出 undefined，非有限值缺少兜底`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/httpPortFallback.ts`
  - `packages/kernel/tests/httpPort.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxAttempts: NaN` 时零次尝试并 `throw undefined` | `Math.max(1, Math.floor(NaN))` 得到 `NaN`，`i < NaN` 恒 false，循环不执行且 `lastError` 未赋值 |
| `maxAttempts: Infinity` 循环无上界 | 未对非有限值做归一化 |
| 契约「须 ≥ 1」未覆盖非有限数值 | 仅 `Math.max(1, Math.floor(...))`，未校验 `Number.isFinite` |

**成功标准**：`maxAttempts` 非有限值（NaN/±Infinity）按 1 次尝试兜底；循环至少执行一次，`lastError` 必有值（EADDRINUSE 正常抛出）；有限 `maxAttempts` 的 `Math.max(1, floor)` 语义与 `allowShift=false` 单次尝试语义不变。

## 2. 实施原则

- 只归一化 `attempts` 计算，不改顺延条件、错误识别与循环体逻辑。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增 NaN maxAttempts 回归测试

在 `packages/kernel/tests/httpPort.test.ts` 的端口顺延 describe 新增：

- `maxAttempts: Number.NaN`、`allowShift:true`、`start` 始终抛 `addrInUse(port)`；
- 断言 rejected 错误含 `EADDRINUSE: 18990`，且 `tried` 为 `[18990]`（恰好尝试一次）；
- 既有顺延/显式端口/非 EADDRINUSE/全部耗尽用例保持通过。

先运行 `cd packages/kernel && bun test tests/httpPort.test.ts` 确认 RED。

### Task 2（GREEN）：归一化 attempts 为有限正整数

修改 `httpPortFallback.ts`：

```ts
const rawAttempts = Number.isFinite(opts.maxAttempts)
  ? Math.floor(opts.maxAttempts)
  : 1;
const attempts = Math.max(1, rawAttempts);
const lastAttempt = opts.allowShift ? attempts : 1;
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #613`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN 零次尝试与 undefined 抛出；
- 既有端口顺延、显式禁止顺延、非 EADDRINUSE 立即抛出、尝试耗尽抛最后错误用例不回归；
- 不改 `isAddressInUseError` 判定。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 Infinity 期望无限重试 | 文档明确 `maxAttempts` 为有限最大次数且须 ≥1；无限重试会挂死启动流程，归一到 1 是最安全的有界兜底 |
| NaN/负值 | 均归一到 1 次尝试，保证至少尝试首选端口并按真实错误抛出 |

## 6. 明确不做

- 不修改 `ports.ts` 的端口字符串解析；
- 不新增 `maxAttempts` 错误类型或对外导出常量。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/httpPortFallback.ts`：`attempts` 计算对非有限 `maxAttempts` 归一为 1 次尝试。
- 回归测试（`packages/kernel/tests/httpPort.test.ts`）新增 1 例，覆盖 NaN `maxAttempts` 时恰好尝试一次并抛出 EADDRINUSE。
- 修复前 RED：NaN 场景抛出 `undefined` 且 `tried` 为空。
- 修复后验证：
  - `cd packages/kernel && bun test`：181 pass / 0 fail（23 files）
  - `cd packages/kernel && bun run typecheck`：通过
