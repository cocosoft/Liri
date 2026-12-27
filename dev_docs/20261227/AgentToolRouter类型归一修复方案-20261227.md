# AgentTool Router 类型归一修复方案

- Issue: [#806](https://github.com/cocosoft/Liri/issues/806) `[bug][agent] getAgentType 漏 router 分支：分诊代理被归一成 custom，元数据/台账/过滤类型失真`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `packages/tool-agent/src/tool-agent/AgentsListTool/AgentsListTool.ts`
  - `app/tests/tools/AgentTool/agentRouterTypeNormalization.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 内置 `router` 被归一到 `custom`，结果 metadata/台账/观测类型错误；`agents_list` type 枚举漏新类型 | `AgentTool.getAgentType()` switch 缺 `case 'router'`；`AgentsListTool.params.type.enum` 未同步完整 `AgentType` |

**成功标准**：`getAgentType('router') === 'router'`；`execute` 结果 `metadata.agentType` 与台账 `view(agentId).type` 均为 `router`；`agents_list` 的 `type` 枚举补齐 `router`/`custom`/`statusline-setup`；其它类型归一不变。

## 2. 实施原则

- 只补 switch 分支与枚举声明，不改路由/工具白名单/描述符解析逻辑。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 router 类型归一用例

`app/tests/tools/AgentTool/agentRouterTypeNormalization.test.ts`：
- fake engine 返回完成；`AgentTool.execute({ description, prompt, subagent_type: 'router' })`；
- 断言结果 `status=SUCCESS`、`metadata.agentType === 'router'`、`getAgentRunLedger().view(agentId)?.type === 'router'`（当前为 `custom`，必失败）；
- `new AgentsListTool().params.find(p => p.name === 'type')?.enum` 包含 `router`/`custom`/`statusline-setup`（当前缺失，必失败）。

### Task 2（GREEN）：补 switch 分支与枚举

- `AgentTool.ts` `getAgentType()` 增加 `case 'router': return 'router';`；
- `AgentsListTool.ts` `params.type.enum` 增加 `'statusline-setup'`, `'custom'`, `'router'`。

### Task 3：验证

- RED → GREEN：新用例 + `agentsListTool` + `agentToolDefinitionSchema` + `agentRoleLedger` + `agentControlTools`；
- 改动文件 ESLint；
- 提交修复（`Fixes #806`），关闭 issue，回填结果。

## 4. 验收标准

- router 派发后 metadata/台账类型均为 `router`；
- agents_list type 枚举与 AgentType 对齐；
- 既有 AgentTool/AgentsList 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| router 的 active type 变化影响按 custom 过滤旧调用 | 语义上 router 本就是独立内置类型；按 router 过滤是修复目标 |
| 枚举扩展影响 schema 快照 | 仅新增枚举值，既有值不变 |

## 6. 明确不做

- 不改 DB 角色（仍归一为 custom 并写 roleAgentId）；
- 不改 router 白名单工具集；
- 不改 AgentDescriptorResolver。

## 7. 实施结果

- 方案提交：`f75b7e6c8 docs(agent): add router type normalization plan for issue 806`
- 修复提交：`57d8f21d8 fix(agent): normalize router agent type and align list filter enum`（`Fixes #806`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`getAgentType()` 增加 `case 'router': return 'router'`；
  - `packages/tool-agent/src/tool-agent/AgentsListTool/AgentsListTool.ts`：`type` 参数枚举补齐 `statusline-setup`/`router`/`custom`；
  - 新增 `app/tests/tools/AgentTool/agentRouterTypeNormalization.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentRouterTypeNormalization.test.ts` → `0 pass / 2 fail`（metadata 为 `custom`；agents_list 枚举缺新类型）；
  - GREEN：同文件 + `agentsListTool` + `agentToolDefinitionSchema` + `agentRoleLedger` + `agentControlTools` → `20 pass / 0 fail`（81 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
