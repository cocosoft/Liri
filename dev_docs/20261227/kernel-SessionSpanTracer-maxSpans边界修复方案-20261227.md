# kernel SessionSpanTracer maxSpans 边界修复方案

- Issue: [#1024](https://github.com/cocosoft/Liri/issues/1024) `[bug][kernel] SessionSpanTracer maxSpans 为 NaN/小数时 span 数组与 activeSpans 不裁剪，无界增长`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/SessionSpanTracer.ts`
  - `packages/kernel/tests/SessionSpanTracer.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxSpans: NaN` 时 spans/activeSpans 永不裁剪（无界增长） | `length <= NaN` 恒 false；`overflow = length - NaN = NaN`；`splice(0, NaN)` 删除 0 条 |
| 小数 `maxSpans`（如 1.5）实际保留超过上限 | `splice(0, length - 1.5)` 删除数被向零截断（0.5→0） |
| 与 maxSpans=0 (#501) 及 TtlCache/PerformanceProfiler/EventBus 容量边界不一致 | 构造期未归一化 maxSpans |

**成功标准**：`maxSpans` 构造期归一化为有限非负整数（下取整；NaN/±Infinity 归 0 不保留；缺省仍 500）；`trimSpans` 继续同步移除多余 span 及其 activeSpans 条目；读取隔离/统计语义不变。

## 2. 实施原则

- 构造期：`const rawMaxSpans = maxSpans; this.maxSpans = Number.isFinite(rawMaxSpans) ? Math.max(0, Math.floor(rawMaxSpans)) : 0;`；
- 不改 `trimSpans`、`startSpan`/`startChildSpan`/`endSpan`/`cloneRecord`；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 maxSpans 边界回归测试

在 `packages/kernel/tests/SessionSpanTracer.test.ts` 新增 describe：

1. `new SessionSpanTracer(Number.NaN)` 创建 5 个 span ⇒ `getAllSpans()` 空、`getActiveSpans()` 空、`getStats()` total/active 为 0；
2. `new SessionSpanTracer(1.5)` 创建 2 个 span ⇒ 保留 1 个、active 1 个；
3. 既有 maxSpans=0/裁剪/引用隔离用例不回归。

先运行 `cd packages/kernel && bun test tests/SessionSpanTracer.test.ts` 确认 RED。

### Task 2（GREEN）：构造期归一化 maxSpans

修改 `SessionSpanTracer` 构造函数按实施原则归一化。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #1024`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN 与小数上限，并断言 activeSpans 同步裁剪；
- 既有 maxSpans=0、裁剪旧 span 后 endSpan 无害、引用隔离用例不回归；
- 不改公开接口签名与默认值 500。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 Infinity 期望无界 span | 无界会持续累积事件/属性造成内存泄漏；按非法非有限值归 0 不保留，需要更大容量应传有限正整数 |
| 正小数上限 | 向下取整为整数条目上限，与容量语义一致 |
| maxSpans=0 | 已由 #501 支持，归一化后保持不保留任何记录 |

## 6. 明确不做

- 不改 `generateId` 与 sha256 ID 生成；
- 不新增 span 导出/采样配置。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/SessionSpanTracer.ts`：构造期将 `maxSpans` 归一化为有限非负整数（非有限归 0）。
- 回归测试（`packages/kernel/tests/SessionSpanTracer.test.ts`）新增 1 例，覆盖 NaN 与小数 maxSpans 的 spans/activeSpans 裁剪。
- 修复前 RED：NaN 创建 5 个 span 全部保留；1.5 创建 2 个保留 2 个。
- 修复后验证：
  - `cd packages/kernel && bun test`：210 pass / 0 fail（30 files）
  - `cd packages/kernel && bun run typecheck`：通过
