# kernel EventBusOTelBridge 并发 span 关联键隔离修复方案

- Issue: [#698](https://github.com/cocosoft/Liri/issues/698) `[bug][kernel] EventBusOTelBridge activeSpanMap 仅按 start 事件类型单槽位，并发同名起始事件相互覆盖导致 span 泄漏与进度/结束错配`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBusOTelBridge.ts`
  - `packages/kernel/tests/EventBusOTelBridge.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 并发同名 start 事件后一个覆盖前一个，前一个 span 永不结束（泄漏） | `activeSpanMap: Map<startEvent, { span, depth }>` 按事件类型单槽位存储 |
| progress 事件挂到错误 span / end 结束错误 span / 某次 end 丢失 | 所有同名 span 共用同一槽位，progress/end 只能取到最后一个 |
| 无法按业务标识配对起止 | 未按 payload 关联键（workItemId/taskId/ruleId+filePath 等）分桶 |

**成功标准**：并发同名 start 事件按关联键各自保存活跃 span；progress 与 end 按同一关联键定位正确 span；每个 span 恰好被结束一次；缺键旧事件保持兼容回退（单桶取唯一/多桶取最近）；`getOTelBridgeStats`/`resetOTelBridge` 统计并清理全部桶。

## 2. 实施原则

- `activeSpanMap` 改为两层映射：`Map<startEvent, Map<key, ActiveSpanEntry>>`；
- 按事件类型定义 `SPAN_KEY_FIELDS`（与 Orchestration 事件载荷标识一致）：
  `ORCH_START: workItemId`、`ORCH_TASK_START: taskId`、`COUNCIL_START: sessionId`、`COUNCIL_ROUND: sessionId+round`、`SWARM_DISPATCH: swarmSessionId`、`RULE_CHECK_START: ruleId+filePath`、`CONTEXT_LAYER_LOAD: layer`；
- 统一 helper：`extractSpanKey` / `findEntry`（精确键优先；未命中时单桶退化，多桶回退最近条目以兼容旧事件）/ `findLatestEntry`（父 span 查找）/ `setEntry` / `removeEntry`；
- 保留既有 `PROGRESS_PARENT_START` 显式父映射与最长前缀回退逻辑。

## 3. 任务分解

### Task 1（RED）：新增并发 span 回归测试

在 `packages/kernel/tests/EventBusOTelBridge.test.ts`：

- 扩展假 tracing：记录 span attributes（含 taskId/workItemId），并让 `initEventBusOTelBridge` 在测试文件内只初始化一次（共享 bridge 订阅，每用例重新注册假 tracing 并 `resetOTelBridge`）；
- 新增并发用例：
  - 连续发布 `ORCH_START(w1)`、`ORCH_START(w2)`、`ORCH_TASK_START(t1)`、`ORCH_TASK_START(t2)`、`ORCH_TASK_PROGRESS(t1)`；
  - 断言创建 2 个 `dag.execute` 与 2 个 `dag.task` span；progress 只挂在 t1 的 `dag.task`，t2 无事件；
  - `ORCH_TASK_END(t1)` 只结束 t1 span，`ORCH_TASK_END(t2)` 结束 t2；
  - `ORCH_END(w1)`/`ORCH_END(w2)` 分别只结束对应 workItem 的 `dag.execute` span。

先运行 `cd packages/kernel && bun test tests/EventBusOTelBridge.test.ts` 确认 RED。

### Task 2（GREEN）：两层映射 + 关联键查找

修改 `EventBusOTelBridge.ts`：

- 引入 `ActiveSpanEntry`、`SPAN_KEY_FIELDS`、两层 `activeSpanMap` 与 `extractSpanKey/findLatestEntry/findEntry/setEntry/removeEntry`；
- `startSpanForEvent`：父条目取 `findLatestEntry(config.parentEvent)`，写入 `setEntry(eventType, extractSpanKey(eventType,payload), {...})`；
- `endSpanForEvent`：`findEntry(startEvent,payload)` 取条目，`removeEntry` 精准摘除；
- `recordSpanEvent`：按 `findEntry(parentStartEvent,payload)` 定位父 span；
- `getOTelBridgeStats` / `resetOTelBridge` 遍历所有桶。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #698`），关闭 Issue。

## 4. 质量保证

- 新增并发用例覆盖跨 span 泄漏、progress 错配、end 错配；
- 既有单实例 `task progress 挂在 dag.task` / `swarm agent status 挂在 swarm.dispatch` 用例不回归；
- 不改 `START_EVENT_SPAN_MAP` / `END_EVENT_TO_START` / `PROGRESS_EVENTS` 的对外映射。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧事件缺少关联键字段 | `extractSpanKey` 返回空键；单桶时 `findEntry` 退化取唯一条目，多桶时回退最近条目，保持既有尽力配对行为 |
| 父 span 并发（如多个 workItem 的 ORCH_START） | 子事件无父标识字段时仍取最近活跃父条目（与修复前一致）；各 span 至少独立存在并可被各自 end 结束 |
| COUNCIL_ROUND / CONTEXT_LAYER_LOAD 等无 end 映射的 span | 仍由 `resetOTelBridge`/后续 start 覆盖管理；本次不扩展 end 映射覆盖范围 |

## 6. 明确不做

- 不修改事件载荷定义与 app 侧发射点；
- 不重构 `initEventBusOTelBridge()` 的重复初始化幂等性。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBusOTelBridge.ts`：`activeSpanMap` 改为按 start 事件类型 + 关联键两层分桶，新增键提取/查找/写入/摘除 helper，统计与重置遍历全部桶。
- 回归测试（`packages/kernel/tests/EventBusOTelBridge.test.ts`）新增并发 span 用例，并扩展假 tracing 记录 span attributes。
- 修复前 RED：并发 task 场景 t1 progress 未挂到 t1 span（错配到 t2），root span 被错误结束/泄漏。
- 修复后验证：
  - `cd packages/kernel && bun test`：184 pass / 0 fail（23 files）
  - `cd packages/kernel && bun run typecheck`：通过
