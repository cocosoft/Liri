# kernel EventBusOTelBridge progress 父 span 匹配修复方案

- Issue: [#602](https://github.com/cocosoft/Liri/issues/602) `[bug][kernel] EventBusOTelBridge.findParentStartEvent 仅按首个前缀匹配，task 进度挂到 DAG 根 span 且 swarm/context 进度事件无法匹配而丢失`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBusOTelBridge.ts`
  - `packages/kernel/tests/EventBusOTelBridge.test.ts`（新增）

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `ORCH_TASK_PROGRESS` 挂到根 span `dag.execute` 而非任务 span `dag.task` | `findParentStartEvent()` 遍历 `activeSpanMap` 做首个 `startsWith` 匹配；`ORCH_START` base `orch:dag` 先匹配，未选择更具体的 `ORCH_TASK_START` base `orch:dag:task` |
| `SWARM_AGENT_STATUS` / `CONTEXT_RULE_INJECT` progress 事件被静默丢弃 | `SWARM_DISPATCH` / `CONTEXT_LAYER_LOAD` 无 `:start` 后缀，去掉后缀后的完整事件名与 progress 事件无前缀关系；`findParentStartEvent` 返回 `undefined` |
| 结果依赖 `activeSpanMap` 插入顺序 | 同上，首个匹配而非显式映射/最长匹配 |

**成功标准**：progress 事件按显式映射挂到最具体的活跃父 span（task progress → dag.task；swarm agent status → swarm.dispatch；rule progress → rule.check；council detail → council.debate；context rule inject → context.layer）；未知 progress 事件回退到最长前缀匹配；无匹配父 span 时仍安全忽略。

## 2. 实施原则

- 增加 `PROGRESS_PARENT_START` 显式映射表（progress event → start event），优先使用且要求对应 start span 当前活跃；
- `findParentStartEvent()` 的通用回退改用**最长前缀**（base 长度最大者），不再按 Map 插入序返回首个命中；
- 不改 `START_EVENT_SPAN_MAP` / `END_EVENT_TO_START` / span 创建与深度控制逻辑。

## 3. 任务分解

### Task 1（RED）：新增回归测试

新增 `packages/kernel/tests/EventBusOTelBridge.test.ts`：

- 通过 `registerOTelSpi(container, { getTracing: () => fakeTracing })` 注入记录型假 tracing（记录创建 span 与 `addEvent`）；
- 调用 `initEventBusOTelBridge()`；
- 发布 `ORCH_START → ORCH_TASK_START → ORCH_TASK_PROGRESS`，断言 `dag.task` span 收到 `ORCH_TASK_PROGRESS`、`dag.execute` span 不收到；
- 结束 DAG span 后发布 `SWARM_DISPATCH → SWARM_AGENT_STATUS`，断言 `swarm.dispatch` span 收到 `SWARM_AGENT_STATUS`；
- 结束 SWARM span 并 `resetOTelBridge()` 清理活跃状态。

先运行 `cd packages/kernel && bun test tests/EventBusOTelBridge.test.ts` 确认 RED。

### Task 2（GREEN）：显式映射 + 最长前缀回退

修改 `EventBusOTelBridge.ts`：

```ts
const PROGRESS_PARENT_START: Record<string, string> = {
  [OrchestrationEventType.ORCH_TASK_PROGRESS]: OrchestrationEventType.ORCH_TASK_START,
  [OrchestrationEventType.RULE_CHECK_PROGRESS]: OrchestrationEventType.RULE_CHECK_START,
  [OrchestrationEventType.COUNCIL_DETAIL]: OrchestrationEventType.COUNCIL_START,
  [OrchestrationEventType.CONTEXT_RULE_INJECT]: OrchestrationEventType.CONTEXT_LAYER_LOAD,
  [OrchestrationEventType.SWARM_AGENT_STATUS]: OrchestrationEventType.SWARM_DISPATCH,
};
```

`findParentStartEvent()`：先查映射且 `activeSpanMap.has(mapped)` 则返回；否则遍历 active keys 取满足 `startsWith(base)` 且 `base.length` 最大者。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #602`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖 task progress 正确父 span 与 swarm status 不再丢失；
- 既有 kernel 178 条测试不回归（含 OrchestrationMetrics 对全局事件总线的消费）；
- 测试结束调用 `resetOTelBridge()` 并断言 `getOTelBridgeStats().activeSpans === 0`（可选）。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 指定父 start span 当前未活跃（如 task 已结束但根仍在） | 映射未命中时回退到最长前缀（task progress 可落到 root `orch:dag`），不丢事件 |
| 注入假 OTel SPI 影响同进程后续测试 | 假 tracing 方法均为安全记录/空操作，不抛错；测试为 kernel 包内独立文件，结束后 `resetOTelBridge()` 清理活跃 span |
| `COUNCIL_DETAIL` 父 span 选择 | 显式映射到 `COUNCIL_START`（辩论级 span）；`COUNCIL_ROUND` 仍由 start/end 生命周期管理 |

## 6. 明确不做

- 不重构 `activeSpanMap` 的并发多实例 key（当前按 start 事件类型单槽位，属另一独立问题）；
- 不修改 `initEventBusOTelBridge()` 的重复初始化幂等性。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBusOTelBridge.ts`：新增 `PROGRESS_PARENT_START` 显式映射，`findParentStartEvent()` 映射优先 + 最长前缀回退。
- 回归测试（`packages/kernel/tests/EventBusOTelBridge.test.ts`）新增 1 例，覆盖 DAG task progress 父 span 与 SWARM agent status 进度记录。
- 修复前 RED：task progress 记到 `dag.execute`（`dag.task` 为空）；swarm status 未匹配父 span 被丢弃。
- 修复后验证：
  - `cd packages/kernel && bun test`：179 pass / 0 fail（23 files）
  - `cd packages/kernel && bun run typecheck`：通过
