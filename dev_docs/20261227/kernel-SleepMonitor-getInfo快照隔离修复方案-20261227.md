# kernel SleepMonitor getInfo 快照隔离修复方案

- Issue: [#1035](https://github.com/cocosoft/Liri/issues/1035) `[bug][kernel] SleepMonitor.getInfo 返回内部 SleepInfo 引用，外部修改污染检测信息与恢复日志`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/sleep/SleepMonitor.ts`
  - `packages/kernel/tests/sleepMonitor.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 修改 `getInfo()` 返回值会改写内部休眠信息 | `getInfo()` 直接 `return this.info`，泄漏可变对象引用 |
| `resolve()` 恢复日志的 `lagMs` 被外部篡改 | `resolve` 读取 `info?.lagMs`，与外部共享同一对象 |
| 污染后续状态/观测接口 | 同上，`lagMs`/`detectedAt` 可变 |

**成功标准**：`getInfo()` 返回 `SleepInfo` 浅拷贝；外部修改返回值不影响内部 `info`、后续 `getInfo()` 与 `resolve()` 日志；未暂停时仍返回 null；`detectTick`/`resolve`/`isPaused` 语义不变。

## 2. 实施原则

- `getInfo()` 改为 `return this.info ? { ...this.info } : null;`；
- 不改内部 `publishDetected`/`resolve`/`detectTick` 逻辑；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 getInfo 快照隔离测试

在 `packages/kernel/tests/sleepMonitor.test.ts` 新增用例：

- `detectTick(1000)` 正常后推进 `fakeNow` 2 小时，触发 `detected`；
- 取 `info = monitor.getInfo()!` 保存 `originalLag/originalDetectedAt`；
- 修改 `info.lagMs=0`、`info.detectedAt=0`；
- 断言再次 `getInfo()` 的 `lagMs===originalLag`、`detectedAt===originalDetectedAt`；
- 末尾 `monitor.resolve(false)` 清理暂停状态。

先运行 `cd packages/kernel && bun test tests/sleepMonitor.test.ts` 确认 RED。

### Task 2（GREEN）：getInfo 返回浅拷贝

修改 `SleepMonitor.getInfo()` 按实施原则返回副本。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1035`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖外部修改 lagMs/detectedAt 不污染内部；
- 既有正常 tick/detected/resolve/幂等事件用例不回归；
- 不改公开方法签名与事件 payload 结构。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖对象引用相等 | `getInfo` 为只读诊断接口，调用方应按字段读取；返回快照符合封装契约 |
| 性能 | 每次仅克隆两个原始值字段，开销可忽略 |

## 6. 明确不做

- 不改变休眠判定阈值/暂停状态机；
- 不修改 SLEEP_EVENTS 事件名与 payload。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/sleep/SleepMonitor.ts`：`getInfo()` 返回 `SleepInfo` 浅拷贝。
- 回归测试（`packages/kernel/tests/sleepMonitor.test.ts`）新增 1 例，覆盖外部修改 getInfo 返回值不污染内部。
- 修复前 RED：修改返回 info.lagMs 后再次 getInfo 返回 0。
- 修复后验证：
  - `cd packages/kernel && bun test`：212 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
