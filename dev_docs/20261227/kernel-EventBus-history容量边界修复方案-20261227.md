# kernel EventBus history 容量边界修复方案

- Issue: [#972](https://github.com/cocosoft/Liri/issues/972) `[bug][kernel] EventBus history maxHistorySize 为 NaN/小数时历史记录不裁剪或超出上限（NaN 无界增长）`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBus.ts`
  - `packages/kernel/tests/EventBusHistory.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `maxHistorySize: NaN` 时历史永不裁剪（无界增长/内存泄漏） | 构造期直接保存原始值；`length > NaN` 恒 false |
| 非整数上限（如 2.5）实际保留条数超过上限 | `splice(0, length - 2.5)` 删除数被 `ToIntegerOrInfinity` 截断（0.5→0） |
| 与 TtlCache/SessionCache 的容量归一化边界不一致 | 未做有限非负整数归一化 |

**成功标准**：`maxHistorySize` 构造期归一化为有限非负整数（下取整；NaN/±Infinity 归 0 不保存历史；缺省仍 1000）；正容量保留最新 N 条语义不变；快照/过滤行为不变。

## 2. 实施原则

- 构造期：`const rawMax = options?.maxHistorySize ?? 1000; this.#maxHistorySize = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 0;`；
- `recordHistory` 裁剪逻辑保持不变（归一化后 `length - max` 为整数）；
- 不改 `getHistory` 快照/过滤逻辑。

## 3. 任务分解

### Task 1（RED）：新增容量边界回归测试

在 `packages/kernel/tests/EventBusHistory.test.ts` 新增：

1. `{ historyEnabled:true, maxHistorySize:Number.NaN }` 发布 5 条 ⇒ `getHistory().length === 0`；
2. `{ historyEnabled:true, maxHistorySize:2.5 }` 发布 4 条 ⇒ 长度 2，且为最新两条（倒序返回 `[3, 2]`）；
3. 既有快照隔离用例不回归。

先运行 `cd packages/kernel && bun test tests/EventBusHistory.test.ts` 确认 RED。

### Task 2（GREEN）：构造期归一化 maxHistorySize

修改 `EventBus.ts` 构造函数按实施原则归一化。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #972`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 NaN 与小数上限；
- 既有 EventBusHistory 快照隔离与其它事件总线用例不回归；
- 不改 history 默认值 1000 与历史条目结构。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 Infinity 期望无界历史 | 无界历史会线性泄漏内存；按非法非有限值归 0 禁用保存（需无界历史的调用方应谨慎使用 historyEnabled，本仓无此用法） |
| 负数上限 | 归 0，不保存历史，避免异常裁剪逻辑 |
| 正小数上限 | 向下取整为整数条目上限，与容量语义一致 |

## 6. 明确不做

- 不修改 `getHistory({limit})` 的既有过滤语义；
- 不调整 `createEventBus` 工厂签名。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBus.ts`：构造期将 `maxHistorySize` 归一化为有限非负整数（非有限归 0）。
- 回归测试（`packages/kernel/tests/EventBusHistory.test.ts`）新增 1 例，覆盖 NaN 归 0 与小数向下取整。
- 修复前 RED：NaN 上限发布 5 条保留 5 条；2.5 上限保留 3 条。
- 修复后验证：
  - `cd packages/kernel && bun test`：203 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
