# kernel EventBusOTelBridge 初始化幂等修复方案

- Issue: [#742](https://github.com/cocosoft/Liri/issues/742) `[bug][kernel] initEventBusOTelBridge 重复调用重复注册全局事件监听，产生重复 span/事件（缺少幂等守卫）`
- 日期：2026-12-27
- 关联文件：
  - `packages/kernel/src/core/events/EventBusOTelBridge.ts`
  - `packages/kernel/tests/EventBusOTelBridge.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 重复调用 `initEventBusOTelBridge()` 后同一事件触发多个监听器 | 函数每次无条件执行三组 `globalEventBus.on(...)` 订阅，无初始化标记 |
| 创建重复 span/重复 addEvent/重复 end | 同上；相同关联键后一个 start 覆盖前一个活跃条目还会泄漏前一个 span |
| 监听器数量随调用次数线性增长 | 无卸载/去重机制，`resetOTelBridge()` 仅清理活跃 span |

**成功标准**：`initEventBusOTelBridge()` 在首次调用完成全部订阅后，后续重复调用为 no-op；`resetOTelBridge()` 仍仅结束并清理活跃 span，不影响已注册监听与初始化标记；既有 progress 父 span 归属、并发关联键隔离、span 结束流程不回归。

## 2. 实施原则

- 模块级 `let initialized = false;`；函数入口 `if (initialized) return; initialized = true;`；
- 保留 `resetOTelBridge()` 现有语义（不重置 initialized，避免 reset 后 re-init 反而重复订阅）；
- 不改事件映射表/订阅回调逻辑。

## 3. 任务分解

### Task 1（RED）：新增重复初始化回归测试

在 `packages/kernel/tests/EventBusOTelBridge.test.ts` 新增用例：

- 注入新的假 tracing 后连续调用 `initEventBusOTelBridge()` 两次；
- `resetOTelBridge()` 清理活跃 span 后清空 `spans`；
- 发布 `ORCH_START({workItemId:'dup'})` + `ORCH_END({workItemId:'dup'})`；
- 断言 `dag.execute` span 恰好 1 个（修复前重复监听会创建 2+ 个）。

先运行 `cd packages/kernel && bun test tests/EventBusOTelBridge.test.ts` 确认 RED。

### Task 2（GREEN）：初始化幂等守卫

修改 `EventBusOTelBridge.ts` 的 `initEventBusOTelBridge()` 顶部加初始化标记早退。

### Task 3：验证与收尾

- `cd packages/kernel && bun test`（全量）
- `cd packages/kernel && bun run typecheck`
- 回填本方案「实施结果」，提交修复（`Fixes #742`），关闭 Issue。

## 4. 质量保证

- 新增用例覆盖重复 init 不重复创建 span；
- 既有 task progress/swarm status 父 span 用例、并发关联键 span 隔离用例不回归；
- 不改 `resetOTelBridge` 对活跃 span 的清理行为。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 应用需要热重载桥接监听器 | 当前无卸载 API；若未来支持重载，应新增显式 `disposeEventBusOTelBridge` 在重置 initialized 前解除订阅，本次保持最小幂等修复 |
| 测试进程共享全局 EventBus 订阅 | 测试文件内已用模块级 `ensureBridge()` 只初始化一次；幂等守卫确保额外直接调用不叠加监听 |

## 6. 明确不做

- 不新增事件总线级 listener 去重（各事件回调不同，监听器本身不同）；
- 不重构 `START_EVENT_SPAN_MAP` / `PROGRESS_PARENT_START` 映射。

## 实施结果（2026-12-27）

- 已修复 `packages/kernel/src/core/events/EventBusOTelBridge.ts`：新增 `initialized` 标记，重复调用 `initEventBusOTelBridge()` 直接返回。
- 回归测试（`packages/kernel/tests/EventBusOTelBridge.test.ts`）新增 1 例，覆盖重复 init 后仅创建一个 `dag.execute` span。
- 修复前 RED：重复 init 导致发布一次 ORCH_START 创建 2 个 `dag.execute` span。
- 修复后验证：
  - `cd packages/kernel && bun test`：193 pass / 0 fail（26 files）
  - `cd packages/kernel && bun run typecheck`：通过
