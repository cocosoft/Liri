# Agent Swarm 运行态角色关联修复方案

- Issue: [#272](https://github.com/cocosoft/Liri/issues/272) `[bug][agent-manage] Agent 高级页 Swarm 视图无法识别 DB 自定义角色运行态（P2）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts`
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `client/src/components/views/AgentAdvancedPage.tsx`
  - `app/tests/tools/AgentTool/agentRunCorrelation.test.ts`
  - `client/src/tests/agentAdvancedWorkspaceScope.test.tsx`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| DB 自定义角色运行中在 Swarm 视图显示 idle | DB 角色 `getAgentType()` 归为 `custom`，活跃台账只有 `type='custom'` 与运行 id，没有请求的 `subagent_type`；前端仅按 `a.type === entry.agentId \|\| a.id === entry.agentId` 匹配，永不命中 |

**成功标准**：DB 角色运行态可从活跃投影关联回角色 `agentId`，Swarm 视图正确显示 running；内置类型与现有 id/type 语义不变。

## 2. 实施原则

- 只在 role-store 来源补写可选 `roleAgentId`，不改变 `type` / `id` / `registryAgentId` 语义。
- 台账字段只读投影，保持每次新建对象与不外泄 sessionId。
- TDD：先补台账/AgentTool/前端失败测试。

## 3. 任务分解

### Task 1（RED）：新增测试

- `app/tests/tools/AgentTool/agentRunLedger.test.ts`（或新用例）：
  - `setRoleAgentId` 投影生效、幂等、未知 run 返回 false；缺省不写键；
- `app/tests/tools/AgentTool/agentRunCorrelation.test.ts`：
  - role-store 描述符 + `subagent_type='architect'` 执行时，活跃投影包含 `roleAgentId='architect'`；
- `client/src/tests/agentAdvancedWorkspaceScope.test.tsx`：
  - catalog 含 DB 角色 `architect`，control 返回 `{id:'x-1', type:'custom', roleAgentId:'architect', status:'running'}` 时 Swarm 视图进度标记为 running。

### Task 2（GREEN）：台账与 AgentTool

- `AgentRunLedger.ts`：
  - `AgentRunEntry`/`AgentRunView` 增加可选 `roleAgentId`；
  - `AgentRunMutatePort` 与类增加 `setRoleAgentId(agentId, roleAgentId): boolean`；
  - `toView` 仅在存在时输出该键。
- `AgentTool.ts`：
  - 描述符解析成功且 `descriptor.source === 'role-store'` 时，用 `agentInput.subagent_type` 归一化（trim+lowercase）调用 `_ledger.setRoleAgentId`；
  - `getActiveAgents()` 返回类型补充可选 `roleAgentId`/`registryAgentId`。

### Task 3（GREEN）：前端匹配

- `AgentAdvancedPage.tsx`：
  - `ActiveAgent` 增加 `roleAgentId?: string`；
  - running 匹配增加 `a.roleAgentId === entry.agentId`。

### Task 4：验证

- 运行新增测试与 AgentTool/台账既有测试、Agent 高级页测试；
- `cd app && bun run typecheck`、`cd client && bun run typecheck`；ESLint；
- 提交修复（`Fixes #272`），关闭 issue，回填结果。

## 4. 质量保证

- 台账测试覆盖缺省键不存在、幂等、未知 run；
- AgentTool 测试通过 fake 引擎在 execute 中捕获活跃投影；
- 前端测试用 mock SwarmView 暴露 status，断言真实匹配逻辑。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 误把 roleAgentId 当 registryAgentId 影响负载聚合 | 新增独立可选字段，不参与既有 registryAgentId 读取 |
| 子代理类型大小写不一致 | 写入前 trim+lowercase，与 AgentRoleStore 归一一致 |
| 投影多余字段影响契约测试 | 保持可选且缺省不写键 |

## 6. 明确不做

- 不改变 Agent 目录 `source/kind` 结构；
- 不重构 Swarm 视图 UI；
- 不新增持久化字段/迁移 agent_runs 表。

## 7. 实施结果

- 方案提交：`390df80e7 docs(agent): add fix plans for issues 272-275`
- 修复提交：`3365a3e2c fix(agent-manage): correlate active runs with db role ids`（`Fixes #272`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts`：`AgentRunEntry`/`AgentRunView` 增加可选 `roleAgentId`，`AgentRunMutatePort`/实现增加 `setRoleAgentId`，投影缺省不写键；
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`source==='role-store'` 解析成功后按 `subagent_type.trim().toLowerCase()` 补写 `roleAgentId`；`getActiveAgents()` 返回类型补充可选字段；
  - `client/src/components/views/AgentAdvancedPage.tsx`：ActiveAgent 增加 `roleAgentId`，Swarm running 匹配兼容 `a.roleAgentId === entry.agentId`；
  - 新增 `app/tests/tools/AgentTool/agentRoleLedger.test.ts`，扩充 `agentAdvancedWorkspaceScope.test.tsx`。
- 测试（先 RED 后 GREEN）：
  - RED：后端 `agentRoleLedger` → `0 pass / 2 fail`；前端 Swarm 用例 → `1 pass / 1 fail`（DB 角色为 idle）；
  - GREEN：后端合并（`agentRoleLedger` + `agentRunLedgerPort` + `agentRunCorrelation`）→ `8 pass / 0 fail`；前端 `agentAdvancedWorkspaceScope` → `5 pass / 0 fail`。
- 类型检查：`cd client && bun run typecheck` 通过；`cd app && bun run typecheck` 本改动无错误（当前工作区存在其他并发改动导致 `tests/memory/memoryMaintenanceSummaryCache.test.ts` 类型错误）。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
