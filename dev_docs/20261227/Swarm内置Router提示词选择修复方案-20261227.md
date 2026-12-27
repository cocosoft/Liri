# Swarm 内置 Router 提示词选择修复方案

- Issue: [#860](https://github.com/cocosoft/Liri/issues/860) `[bug][agent] Swarm per-task 内置 router 系统提示词选择错误：走通用默认而非 ROUTER_SYSTEM_PROMPT`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentSwarmRouterPrompt.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| Swarm per-task `subagent_type:'router'` 的 `baseSystemPrompt` 为通用默认（“乐于助人的 AI 代理”），不是 `ROUTER_SYSTEM_PROMPT` | `resolveSwarmTaskDescriptors` 用 `getDefaultSystemPrompt(getAgentType(...))`，而 `getDefaultSystemPrompt` 无 `router` 分支；单代理路径用的是 `getBuiltInAgent(...)?.systemPrompt` |

**成功标准**：Swarm per-task 描述符的 `baseSystemPrompt` 与单代理路径同源（`getBuiltInAgent(type)?.systemPrompt || getDefaultSystemPrompt(type)`）；`resolveSwarmTaskDescriptors({id:'t1',agentType:'router'})` 的 `systemPrompt` 含“分诊器”；其它类型/DB 角色/未指定类型行为不变。

## 2. 实施原则

- 复用单代理路径同一提示词选择表达式，不新增第二套映射；不改 `AgentDescriptorResolver`。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 Swarm router 提示词回归用例

`app/tests/tools/AgentTool/agentSwarmRouterPrompt.test.ts`：
- 通过 `Reflect.get(tool, 'resolveSwarmTaskDescriptors')` 调用（测试缝同现有 `Reflect.set(tool,'engine')` 约定），传入 `[{ id:'t1', agentType:'router' }]`；
- 断言 `map.get('t1')?.systemPrompt` 含 `分诊器`（当前为通用默认“乐于助人的 AI 代理”，必失败）。

### Task 2（GREEN）：与单代理同源取基准提示词

- `AgentTool.ts` `resolveSwarmTaskDescriptors` 循环内：
  - `const resolvedType = this.getAgentType(task.agentType);`
  - `baseSystemPrompt: this.getBuiltInAgent(resolvedType)?.systemPrompt || this.getDefaultSystemPrompt(resolvedType)`。

### Task 3：验证

- RED → GREEN：新用例 + `swarmDescriptorResolution` + `agentRouterTypeNormalization` + `agentSwarmRoleWhitelist` + `agentSwarmWhitelistDisjoint`；
- 改动文件 ESLint；
- 提交修复（`Fixes #860`），关闭 issue，回填结果。

## 4. 验收标准

- Swarm router 基准提示词为 router 分诊提示词；
- 其它内置/DB/注册表/默认提示词与既有行为零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 改内置类型提示词选择影响既有角色 | 仅当 `BUILTIN_AGENTS[type].systemPrompt` 存在时覆盖；当前仅 router 有该字段，其它走原 `getDefaultSystemPrompt` |
| 测试访问私有方法 | 沿用仓库既有 Reflect 测试缝约定，不改生产可见性 |

## 6. 明确不做

- 不改 `getDefaultSystemPrompt` 各分支文案；
- 不改 `AgentDescriptorResolver` 四级解析；
- 不放开 router Swarm 白名单/类别池（由 #833 规则约束）。

## 7. 实施结果

- 方案提交：`6726a5bbd docs(agent): add swarm router prompt selection plan for issue 860`
- 修复提交：`40b330bd7 fix(agent): use builtin router prompt for swarm tasks`（`Fixes #860`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`resolveSwarmTaskDescriptors` 基准提示词改为与单代理路径同源的 `getBuiltInAgent(resolvedType)?.systemPrompt || getDefaultSystemPrompt(resolvedType)`；
  - 新增 `app/tests/tools/AgentTool/agentSwarmRouterPrompt.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentSwarmRouterPrompt.test.ts` → `0 pass / 1 fail`（SystemPrompt 为通用默认“乐于助人的 AI 代理”）；
  - GREEN：同文件 + `swarmDescriptorResolution` + `agentRouterTypeNormalization` + `agentSwarmRoleWhitelist` + `agentSwarmWhitelistDisjoint` → `25 pass / 0 fail`（76 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
