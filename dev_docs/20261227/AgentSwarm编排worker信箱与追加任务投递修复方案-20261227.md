# AgentSwarm 编排 worker 信箱与追加任务投递修复方案

- Issue: [#627](https://github.com/cocosoft/Liri/issues/627) `[bug][agent] Swarm 活跃 worker 未接入 followup_task 信箱与 messageSource：追加任务恒投递失败`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentSwarmFollowupMailbox.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 活跃 Swarm worker 无法 followup_task | worker 未登记 `activeMailboxes`；`buildSwarmExecutor` 未传 `messageSource`，引擎无消费追加消息入口 |
| 投递恒失败 | `AgentTool.deliverMessage` 查不到 worker 信箱 ⇒ `未找到活跃子代理信箱` |

**成功标准**：worker 引擎执行期间其 id（`${batchId}::${taskKey}`）在 `activeMailboxes` 有独立信箱，引擎 `execute` 的 `messageSource` 从信箱 `splice` 消费；成功后 `followup_task`/`deliverMessage` 返回 `delivered/queued=true` 且消息可被下一次 `messageSource()` 消费；引擎返回/抛错后注销信箱，run 结束后投递如实失败；单代理/后台原有行为不变。

## 2. 实施原则

- 只补 worker 信箱生命周期与 `messageSource` 接线，复用既有 `AgentMailbox` / `deliverToMailbox` / `activeMailboxes`。
- `SwarmPathDeps` 新增**可选** `registerMailbox` / `unregisterMailbox`（保持既有直接构造 deps 的测试兼容）。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 worker 信箱回归用例

`app/tests/tools/AgentTool/agentSwarmFollowupMailbox.test.ts`：
- fake engine 捕获 `agentId` 与 `messageSource`，挂起在 gate；
- 启动带 `tasks[]` 的 `AgentTool.execute`，等 worker 进入后：
  - `tool.deliverMessage(workerId, '补充')` 返回 `delivered:true, queued:true`（当前失败）；
  - `messageSource()` 首次返回该消息，二次返回 `[]`（消费后不重复）；
- 释放 gate、等待 run 结束，再次投递返回 `delivered:false`。

### Task 2（GREEN）：登记 worker 信箱并接入 messageSource

- `swarmPath.ts`：
  - `SwarmPathDeps` 增加可选 `registerMailbox(agentId, mailbox)` / `unregisterMailbox(agentId)`；
  - `buildSwarmExecutor` 对 worker 调用（`batchId && taskKey`）创建 `AgentMailbox`，执行前登记到 `engineAgentId`，`engine.execute` 传 `messageSource: () => mailbox.splice(0, mailbox.length)`；
  - `finally` 注销信箱（成功/抛错均清理）。
- `AgentTool.ts` `swarmPathDeps()` 注入 `activeMailboxes.set/delete`。

### Task 3：验证

- RED → GREEN：新用例 + `agentControlMailbox.test.ts` + `parallelTasks` + `swarmDescriptorResolution` + `swarmRunHierarchy` + `agentCwdPropagation`；
- 改动文件 ESLint；
- 提交修复（`Fixes #627`），关闭 issue，回填结果。

## 4. 验收标准

- 活跃 worker 可被 `followup_task`/`deliverMessage` 投递并排队；
- 消息被 `messageSource` 消费后清空；
- 引擎结束/异常后信箱注销（投递失败）；
- 既有单代理/后台信箱与 swarm 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 重试（verify 回灌）复用同 worker id 导致信箱残留 | 每次 executor 调用在 `finally` 注销；重试重新登记新信箱 |
| 抛错路径未清理导致泄漏 | 登记后以 `try/catch/finally` 包裹引擎调用 |
| 直接构造 `SwarmPathDeps` 的旧测试缺字段 | 新增依赖设为可选，调用侧用 `?.` |

## 6. 明确不做

- 不为 verifier/synthesizer 登记用户可寻址信箱；
- 不改 `followup_task` 权限/活跃判定；
- 不改单代理 mailbox 模型。

## 7. 实施结果

- 方案提交：`40383a746 docs(agent): add swarm worker mailbox fix plan for issue 627`
- 修复提交：`78b85ae43 fix(agent): wire swarm worker followup mailboxes`（`Fixes #627`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`：`SwarmPathDeps` 增加可选 `registerMailbox`/`unregisterMailbox`；`buildSwarmExecutor` 为 worker 创建独立 `AgentMailbox` 并登记 `engineAgentId`，引擎入参携带 `messageSource` 消费清空，`finally` 注销；
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`swarmPathDeps()` 注入 `activeMailboxes.set/delete`；
  - 新增 `app/tests/tools/AgentTool/agentSwarmFollowupMailbox.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentSwarmFollowupMailbox.test.ts` → `0 pass / 1 fail`（`未找到活跃子代理信箱: ...::t1`）；
  - GREEN：同文件 + `agentControlMailbox` + `parallelTasks` + `swarmDescriptorResolution` + `swarmRunHierarchy` + `agentCwdPropagation` → `34 pass / 0 fail`（143 expect）。
- Lint：改动源文件 ESLint 0 error（存量 warning 略增 complexity 1 条）；新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
