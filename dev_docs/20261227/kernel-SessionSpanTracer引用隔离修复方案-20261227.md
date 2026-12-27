# kernel SessionSpanTracer 引用隔离修复方案

- Issue: [#628](https://github.com/cocosoft/Liri/issues/628) `[bug][kernel] SessionSpanTracer 未隔离入参/返回值引用，外部修改 attributes/context/记录会污染内部状态与活跃表`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/SessionSpanTracer.ts`
  - `packages/kernel/tests/SessionSpanTracer.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 调用方修改传入 `attributes` 会污染 Span 属性 | `startSpan` / `startChildSpan` 直接保存 `attributes || {}` 引用 |
| 修改返回的 `context` 会改写内部记录并破坏活跃表查找 | 返回的 `SessionSpanContext` 与 `record.context` 是同一对象；`activeSpans` 按创建时 spanId 建键 |
| 修改 `getAllSpans()/getTraceSpans()/getActiveSpans()` 返回记录会污染内部状态与 `getStats()` | 仅返回数组副本，元素 `SpanRecord` 未克隆 |

**成功标准**：外部修改入参 attributes、返回 context、读取的 SpanRecord（含 attributes/events）均不影响 tracer 内部记录、`getStats()`、`getTraceSpans` 与 `activeSpans`；原始 spanId 仍可正常 `endSpan` 并清空活跃表。

## 2. 实施原则

- 写入时克隆：保存记录时复制 `context` 与 `attributes`；返回给调用方独立 context 副本。
- 读取时克隆：`getAllSpans` / `getTraceSpans` / `getActiveSpans` 返回克隆记录（context/attributes 浅拷贝，events 逐项拷贝且 attributes 浅拷贝）。
- 不改 `endSpan` / `setAttribute` / `addEvent` 的查找逻辑与公开签名。

## 3. 任务分解

### Task 1（RED）：新增引用隔离回归测试

在 `packages/kernel/tests/SessionSpanTracer.test.ts` 新增用例：

1. 修改传入 `attributes.model` 后 `getAllSpans()[0].attributes.model` 仍为原值；
2. 添加 event 后修改读取记录的 `status` / `attributes` / `events[0].attributes` 不影响内部记录与 `getStats()`；
3. 修改返回 `context` 的 `spanId` 不影响内部记录，仍可用原始 spanId 上下文 `endSpan` 并清空 `getActiveSpans()`；
4. 修改 `getActiveSpans()` 返回记录的 `name` 不影响内部记录。

先运行 `cd packages/kernel && bun test tests/SessionSpanTracer.test.ts` 确认 RED。

### Task 2（GREEN）：写入/读取防御性克隆

修改 `SessionSpanTracer.ts`：

- 新增 `cloneRecord(record)` helper：`context: { ...record.context }`、`attributes: { ...record.attributes }`、`events: record.events.map(e => ({ ...e, ...(e.attributes ? { attributes: { ...e.attributes } } : {}) }))`、其余字段浅拷贝；
- `startSpan` / `startChildSpan`：保存 `ctxCopy` 与 `{ ...attributes }`，返回 `{ ...context }` 副本；
- `getAllSpans` / `getTraceSpans` / `getActiveSpans` 返回 `map(cloneRecord)` 结果；
- `startChildSpan` 未采样分支返回副本（现状已是 `{ ...parentContext, ... }`）。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #628`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖入参、context、读取记录三层引用隔离与结束活跃 span；
- 既有环形裁剪 / activeSpans 同步 / maxSpans=0 用例不回归；
- 不改 `SPAN_ATTRIBUTE_KEYS`、ID 生成与统计字段。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方依赖 context 引用相等（ctx === activeSpans record.context） | 该引用相等本身导致污染；公开使用方式是按 context.spanId 传回 `endSpan`/`setAttribute`，克隆后按值相等语义不变 |
| 读取性能 | Span 记录小、读取为诊断/导出路径，克隆成本可忽略 |

## 6. 明确不做

- 不改变 Span 裁剪策略（先前 issue 已修）；
- 不引入深拷贝（attributes 值为扁平结构，浅拷贝符合现有类型）。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/SessionSpanTracer.ts`：写入克隆 context/attributes，读取统一返回 `cloneRecord` 副本。
- 回归测试（`packages/kernel/tests/SessionSpanTracer.test.ts`）新增引用隔离回归用例。
- 修复前 RED：入参 attributes 修改回写记录、读取记录修改污染 `getStats().error`、返回 context 修改改写内部 context。
- 修复后验证：
  - `cd packages/kernel && bun test`：182 pass / 0 fail（23 files）
  - `cd packages/kernel && bun run typecheck`：通过
