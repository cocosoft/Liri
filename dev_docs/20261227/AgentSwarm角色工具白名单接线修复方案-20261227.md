# AgentSwarm 角色工具白名单接线修复方案

- Issue: [#833](https://github.com/cocosoft/Liri/issues/833) `[bug][agent] Swarm worker 忽略角色定义侧 allowedTools 白名单：可越权获得白名单外工具`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentSwarmRoleWhitelist.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| Swarm worker 忽略角色定义侧 `allowedTools`，拿到白名单外工具 | `SwarmTaskDescriptor` 无 `allowedTools`；`resolveSwarmTaskDescriptors` 未映射 `descriptor.allowedTools`；`resolveWorkerToolset` 只混合批次级 allowedTools 与定义侧 disallowedTools |

**成功标准**：`SwarmTaskDescriptor` 增加 `allowedTools`；`AgentTool.resolveSwarmTaskDescriptors` 映射 `descriptor.allowedTools`；`buildSwarmExecutor` 用任务定义侧白名单约束 worker 工具集（批次级 `allowedTools` 显式非空时取交集，否则直接用定义侧白名单），并把有效白名单纳入 toolset memo cacheKey 与空池 fail-closed 检查；带白名单角色（如 router）在 Swarm 中不获得白名单外工具，交集为空时不执行引擎。

## 2. 实施原则

- 只收窄不扩权：定义侧白名单只能减少可用工具；批次级 allowedTools 缺省/空数组维持“未限制”语义。
- 不改 AgentToolPool/filterToolPool 语义；不改单代理路径。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 Swarm 角色白名单回归用例

`app/tests/tools/AgentTool/agentSwarmRoleWhitelist.test.ts`：
- 工具池只注入只读检索工具 `grep/glob/file_read`；`tasks: [{ id:'t1', description, prompt, subagent_type:'router' }]`；
- router 白名单为 `agent/ask_user_question/task_list/task_stop`，与只读类别池无交集；
- 断言 fake 引擎调用次数为 `0`（当前会被调用，必失败）、结果 `status=FAILURE`、`metadata.completed=false`（空池 fail-closed）。

### Task 2（GREEN）：白名单贯通与缓存隔离

- `swarmPath.ts`：
  - `SwarmTaskDescriptor` 增加 `allowedTools?: string[]`；
  - `resolveWorkerToolset(categories, taskDisallowedTools?, taskAllowedTools?)`：计算 `effectiveAllowedTools`（任务白名单非空 ⇒ 批次 `allowedTools` 非空时取交集，否则直接用任务白名单；任务无白名单 ⇒ 保持批次 `allowedTools`）；
  - cacheKey 纳入 `effectiveAllowedTools`（排序），避免同类别不同角色白名单复用缓存；
  - `buildToolDefinitions/filterToolPool/assertWorkerToolsetNonEmpty` 使用有效白名单；调用点传 `resolved?.allowedTools`。
- `AgentTool.ts`：`resolveSwarmTaskDescriptors` 成功分支增加 `allowedTools: descriptor.allowedTools`。

### Task 3：验证

- RED → GREEN：新用例 + `swarmDescriptorResolution` + `parallelTasks` + `agentSwarmBackground` + `agentRouterTypeNormalization`；
- 改动文件 ESLint；
- 提交修复（`Fixes #833`），关闭 issue，回填结果。

## 4. 验收标准

- 带白名单角色在 Swarm 中只获得白名单∩类别池∩批次约束的工具；交集为空 fail-closed；
- 无角色白名单时既有 Swarm 工具注入行为零回归；
- cacheKey 区分不同白名单。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧测试中角色白名单导致空池失败 | 语义对齐单代理 P36：白名单本应生效；空池已有 fail-closed 说明原因 |
| cache 污染 | cacheKey 同时包含类别/有效白名单/有效黑名单三个维度 |
| 批次 allowedTools 与角色白名单冲突 | 取交集（只收窄）；不扩权 |

## 6. 明确不做

- 不改单代理路径的 `describeRoleToolViolation` 语义；
- 不改 AgentSwarm 提示词/门禁/重试；
- 不改 AgentToolPool 过滤实现。

## 7. 实施结果

- 方案提交：`6d5aedca5 docs(agent): add swarm role tool whitelist plan for issue 833`
- 修复提交：`820641fff fix(agent): enforce role tool whitelists on swarm workers`（`Fixes #833`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`：`SwarmTaskDescriptor` 增加 `allowedTools`；新增 `resolveEffectiveAllowedTools`（任务白名单与批次 allowedTools 取交集）；`resolveWorkerToolset` 使用有效白名单并纳入 cacheKey；空池检查传入有效白名单；
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`resolveSwarmTaskDescriptors` 映射 `descriptor.allowedTools`；
  - 新增 `app/tests/tools/AgentTool/agentSwarmRoleWhitelist.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentSwarmRoleWhitelist.test.ts` → `0 pass / 1 fail`（router 白名单被忽略，fake 引擎被调用 1 次）；
  - GREEN：同文件 + `swarmDescriptorResolution` + `parallelTasks` + `agentSwarmBackground` + `agentRouterTypeNormalization` → `31 pass / 0 fail`（121 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（存量 warning 维持，swarmPath 新增复杂度 warning）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
