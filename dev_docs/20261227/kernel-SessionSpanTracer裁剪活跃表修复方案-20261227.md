# kernel SessionSpanTracer 裁剪活跃表修复方案

- Issue: [#501](https://github.com/cocosoft/Liri/issues/501) `[bug][kernel] SessionSpanTracer.trimSpans 裁剪记录时未从 activeSpans 移除，active 可超过 maxSpans 且 maxSpans=0 不生效`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/SessionSpanTracer.ts`
  - `packages/kernel/tests/SessionSpanTracer.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `getActiveSpans()` 数量超过 `maxSpans`，`getStats().active > total` | `trimSpans()` 仅截断 `spans` 数组，未从 `activeSpans` Map 删除被裁剪的 Span |
| 被裁剪但未结束的 Span 长期滞留 `activeSpans`，绕过上限 | 同上，活跃表只增不减（直到显式 endSpan，但记录已不在 spans） |
| `maxSpans=0` 时记录未被裁剪 | `this.spans.slice(-0)` 等价于 `slice(0)`，返回整个数组 |

**成功标准**：`spans` 始终不超过 `maxSpans`；被裁剪的 Span 同步从 `activeSpans` 移除；`getStats().active <= getStats().total`；`maxSpans=0` 时启动 Span 后 `spans` 与 `activeSpans` 均为空；正常 `endSpan` 语义不变。

## 2. 实施原则

- 修复集中在 `trimSpans()`：用明确的溢出数量 `splice` 移除最旧记录，并同步清理 `activeSpans` 中对应 `spanId`（仅当 Map 仍指向同一记录时删除）。
- 不改动 `startSpan` / `startChildSpan` / `endSpan` / `getStats` 公开 API 与 Span ID 生成逻辑。
- TDD：先写失败回归测试确认 RED，再做最小修复。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/SessionSpanTracer.test.ts`：

1. `maxSpans=2` 连续 `startSpan('a'/'b'/'c')`：`getAllSpans()` 保留最近 2 个 `['b','c']`；`getActiveSpans()` 同样为 2 个；`getStats()` 的 `total`/`active` 均为 2；被裁剪的旧 Span 不在活跃表；
2. 对被裁剪旧 Span 调用 `endSpan` 为无害空操作：剩余活跃 Span 不受影响，正常 `endSpan` 仍可结束当前 Span 并写入 `endTime`；
3. `maxSpans=0` 时 `startSpan` 后 `getAllSpans()`、`getActiveSpans()` 均为空，`getStats()` `total`/`active` 均为 0。

先运行 `cd packages/kernel && bun test tests/SessionSpanTracer.test.ts` 确认 RED。

### Task 2（GREEN）：重写 trimSpans

```ts
private trimSpans(): void {
  if (this.spans.length <= this.maxSpans) return;
  const overflow = this.spans.length - this.maxSpans;
  const removed = this.spans.splice(0, overflow);
  for (const span of removed) {
    const active = this.activeSpans.get(span.context.spanId);
    if (active === span) {
      this.activeSpans.delete(span.context.spanId);
    }
  }
}
```

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #501`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖裁剪同步活跃表、旧 Span endSpan 无害、`maxSpans=0` 边界；
- 内核既有 151 条测试不回归；
- 不改动消费方（`app/src/ai/telemetry` 转发导出等）。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 裁剪时误删同 spanId 的新记录 | 删除前校验 `activeSpans.get(spanId) === span` |
| 消费方期望已裁剪 Span 仍完整可结束 | 裁剪即超出 `maxSpans` 容量，记录已不可查询；`endSpan` 按既有逻辑找不到即 no-op，行为一致 |
| `maxSpans` 为负数/分数等异常输入 | 负数会移除全部；分数不是既有契约范围，本次不扩展校验 |

## 6. 明确不做

- 不把 `spans` 改为环形缓冲区（保持数组结构与 getAllSpans 返回顺序语义）；
- 不改 `getTraceSpans` / `trimSpans` 之外的统计逻辑。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/SessionSpanTracer.ts`：`trimSpans()` 用 `splice(0, overflow)` 移除最旧记录，并同步从 `activeSpans` 删除被裁剪记录；`maxSpans=0` 时全部裁剪。
- 回归测试（`packages/kernel/tests/SessionSpanTracer.test.ts`）新增 3 例：裁剪同步活跃表、被裁剪旧 Span `endSpan` 无害、`maxSpans=0` 清空。
- 修复前 RED：新增用例失败（active=3 > total=2；maxSpans=0 仍保留 1 条）。
- 修复后验证：
  - `cd packages/kernel && bun test`：154 pass / 0 fail（17 files）
  - `cd packages/kernel && bun run typecheck`：通过
