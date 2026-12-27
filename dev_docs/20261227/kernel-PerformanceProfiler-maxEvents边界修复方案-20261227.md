# kernel PerformanceProfiler maxEvents 边界修复方案

- Issue: [#992](https://github.com/cocosoft/Liri/issues/992) `[bug][kernel] PerformanceProfiler maxEvents 为 NaN 时事件数组永不裁剪，无界增长（内存泄漏）`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/utils/Performance.ts`
  - `packages/kernel/tests/PerformanceProfiler.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxEvents: NaN` 时事件数组永不裁剪（无界增长/内存泄漏） | 构造期直接保存原始值；`events.length > NaN` 恒 false，每个事件含 memoryUsage/cpuUsage 快照 |
| 非整数上限/负数行为不一致 | 未做有限非负整数归一化，与 TtlCache/SessionCache/EventBus history 边界语义不一致 |
| 长期采样下 `getReport()` 全量扫描放大开销 | 同上 |

**成功标准**：`maxEvents` 构造期归一化为有限非负整数（下取整；NaN/±Infinity 归 0 不保存事件；缺省仍 1000）；正常正容量裁剪语义不变；`recordEvent`/`startEvent`/`endEvent` 返回结构与日志行为不变。

## 2. 实施原则

- 构造期：`const rawMaxEvents = options.maxEvents ?? 1000; this.maxEvents = Number.isFinite(rawMaxEvents) ? Math.max(0, Math.floor(rawMaxEvents)) : 0;`；
- `startEvent`/`recordEvent` 的 push + `if (length > maxEvents) shift()` 保持不变（归一化后 max=0 即 push 后立刻丢弃，事件数组不增长）；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 maxEvents 边界回归测试

新增 `packages/kernel/tests/PerformanceProfiler.test.ts`：

- `new PerformanceProfiler({ enabled:true, maxEvents:Number.NaN, autoReport:false, slowThreshold:999999, verySlowThreshold:999999 })`；
- 记录 1500 条事件后 `getReport()` 返回 `'No performance events recorded'`（不无界累积）；
- 正常 `maxEvents:2` 记录 4 条后 `getReport()` 包含 `Events: 2`；
- `finally` 调用 `destroy()` 清理事件/定时器。

先运行 `cd packages/kernel && bun test tests/PerformanceProfiler.test.ts` 确认 RED。

### Task 2（GREEN）：构造期归一化 maxEvents

修改 `Performance.ts` 构造函数按实施原则归一化 `maxEvents`。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #992`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN 归一与正常上限裁剪；
- 既有 Performance/MemoryCache 与其它 kernel 用例不回归；
- 不改 `PerformanceProfiler` 公开签名与报告格式。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 NaN/Infinity 期望不限制 | 无限制会无界累积高性能事件快照造成内存泄漏；按非法非有限值归 0 不保存（如需更高上限显式传有限正整数） |
| maxEvents=0 时 startEvent/recordEvent 返回对象/id | 与当前 maxEvents=0 行为一致（记录不进入存储），不影响调用方；后续如需可再优化短路 |
| 正小数上限 | 向下取整为整数条目上限 |

## 6. 明确不做

- 不修改 `getReport` 统计逻辑；
- 不新增事件淘汰策略/采样率配置。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/utils/Performance.ts`：构造期将 `maxEvents` 归一化为有限非负整数（非有限归 0）。
- 回归测试（`packages/kernel/tests/PerformanceProfiler.test.ts`）新增 1 例，覆盖 NaN 不无界累积与正常上限裁剪。
- 修复前 RED：maxEvents=NaN 时 1500 条事件全部保留（getReport 包含 Events:1500）。
- 修复后验证：
  - `cd packages/kernel && bun test`：206 pass / 0 fail（28 files）
  - `cd packages/kernel && bun run typecheck`：通过
