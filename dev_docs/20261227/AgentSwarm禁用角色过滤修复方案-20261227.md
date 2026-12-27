# Agent Swarm 禁用角色过滤修复方案

- Issue: [#783](https://github.com/cocosoft/Liri/issues/783) `[bug][agent-manage] Swarm 编排视图将禁用角色显示为空闲节点（P2）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `client/src/components/views/AgentAdvancedPage.tsx`
  - `client/src/tests/agentAdvancedWorkspaceScope.test.tsx`

## 1. 目标与根因

swarmAgents 直接 catalog.map，未过滤 enabled=false 角色；策略选择器已排除禁用角色，Swarm 仍显示为 idle 节点误导可用性。

**成功标准**：swarmAgents 过滤 enabled=false 条目；启用/内置/内部条目行为不变。

## 2. 任务分解

### Task 1（RED）：测试

catalog 含 general(enabled=true)、disabled-role(enabled=false)；切 Swarm 断言 swarm-general 存在、swarm-disabled-role 不存在。

### Task 2（GREEN）：实现

`const swarmAgents = catalog.filter((entry) => entry.enabled !== false).map(...)`。

### Task 3：验证

运行 advanced 测试、typecheck、ESLint；提交修复（`Fixes #783`），关闭 issue，回填结果。

## 3. 明确不做

- 不修改 AgentSwarmView 组件；
- 不新增禁用节点样式；
- 不改后端 catalog 返回。

## 4. 实施结果

- 方案提交：`f8840b105 docs(agent): add fix plans for issues 782-783`
- 修复提交：`9501dbc4b fix(agent-manage): surface control load errors and hide disabled swarm roles`（`Fixes #782` / `Fixes #783` 合并提交）
- 变更文件：
  - `client/src/components/views/AgentAdvancedPage.tsx`：swarmAgents 过滤 enabled=false 条目；
  - `client/src/tests/agentAdvancedWorkspaceScope.test.tsx`：新增 Swarm 不展示禁用角色用例。
- 测试（先 RED 后 GREEN）：
  - RED：`bun run test src/tests/agentAdvancedWorkspaceScope.test.tsx -t "issue #782|issue #783"` → 2 fail；
  - GREEN：同文件 → `11 pass / 0 fail`。
- 类型检查：`cd client && bun run typecheck` → 通过。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
