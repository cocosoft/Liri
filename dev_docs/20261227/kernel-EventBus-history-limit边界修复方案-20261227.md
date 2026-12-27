# kernel EventBus history limit 边界修复方案

- Issue: [#982](https://github.com/cocosoft/Liri/issues/982) `[bug][kernel] EventBus.getHistory 的 limit=0/负数被当作未设置，返回全部历史而非空数组`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBus.ts`
  - `packages/kernel/tests/EventBusHistory.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `limit:0` / 负数返回全部历史而非空数组 | `if (filter?.limit && filter.limit > 0)` 用 truthy 判断，0/负数跳过截断 |
| 小数 limit 截断可能不一致 | 直接 `slice(0, filter.limit)` 依赖 ToInteger 隐式转换 |
| 分页计算 `limit=max(0,n)` 得到 0 时响应被放大 | 同上 |

**成功标准**：提供 `limit` 时按 `Math.max(0, Math.floor(limit))` 截断：0/负数/NaN → 空数组，正小数向下取整，`Infinity` 保留全部；未提供 limit 返回全部；reverse/event 过滤/快照语义不变。

## 2. 实施原则

- 改为 `if (filter?.limit !== undefined)`，计算 `const limit = Math.max(0, Math.floor(filter.limit));` 后 `slice(0, limit)`；
- 不改 `recordHistory` / `clearHistory` 与快照逻辑；
- TDD：先写失败回归测试确认 RED。

## 3. 任务分解

### Task 1（RED）：新增 limit 边界回归测试

在 `packages/kernel/tests/EventBusHistory.test.ts` 新增：

- 发布 3 条：`getHistory({limit:0})`、`getHistory({limit:-1})` 均为 `[]`；
- `limit:2` 与 `limit:2.5` 均返回最新 2 条（倒序 `[3,2]`）；
- 不传 limit 返回全部 3 条；
- 既有快照隔离/maxHistorySize 边界用例不回归。

先运行 `cd packages/kernel && bun test tests/EventBusHistory.test.ts` 确认 RED。

### Task 2（GREEN）：按提供即生效截断 limit

修改 `EventBus.ts` 的 `getHistory()` 条件与归一化逻辑。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #982`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 0/负数/小数 limit 与默认全量；
- 既有 EventBusHistory 与其它 EventBus 用例不回归；
- 不改 `HistoryEntry` 结构与 filter.event 语义。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 调用方传 limit=0 期望「不限」 | 标准 limit 语义 0 为取 0 条；需要全部应省略 limit；本仓无依赖 limit=0 取全量的调用 |
| NaN limit | 归一为 0 条，避免意外返回全量 |
| Infinity | floor Infinity=Infinity，slice 保留全部，合理表达无上限 |

## 6. 明确不做

- 不修改 `packages/service` 中 `SessionLifecycleEventBus` 的同类实现（另行跟踪）；
- 不改 `createEventBus` 工厂签名。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBus.ts`：`getHistory` 对显式 limit 归一化 `Math.max(0, Math.floor(limit))` 后截断；未传 limit 保持全量。
- 回归测试（`packages/kernel/tests/EventBusHistory.test.ts`）新增 1 例，覆盖 limit=0/-1/2/2.5/缺省。
- 修复前 RED：limit:0 返回 3 条（期望 0）。
- 修复后验证：
  - `cd packages/kernel && bun test`：205 pass / 0 fail（27 files）
  - `cd packages/kernel && bun run typecheck`：通过
