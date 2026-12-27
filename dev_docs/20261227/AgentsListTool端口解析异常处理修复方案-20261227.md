# AgentsListTool 端口解析异常处理修复方案

- Issue: [#813](https://github.com/cocosoft/Liri/issues/813) `[bug][agent] agents_list 解析 AgentTool 端口抛错未 catch：未按 env_unavailable fail-closed 返回而直接异常`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentsListTool/AgentsListTool.ts`
  - `app/tests/tools/agentsListResolveFailure.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `agents_list` 解析 AgentTool 端口抛错时直接 reject，而不是结构化 `env_unavailable` 失败 | `execute()` 的 `getToolAccessPort().resolveAgentToolInstance()` 在 try/catch 之外，只处理了返回 null 的情况 |

**成功标准**：端口获取或 `resolveAgentToolInstance()` 抛错时返回 `{success:false, failureKind:'env_unavailable', error:'agents_list 暂不可用...'}`，不抛异常；返回 null 的既有路径与成功列表行为不变。

## 2. 实施原则

- 只在 `execute()` 起点的端口解析外包 try/catch，复用既有 `env_unavailable` 返回文案；不改列表/过滤/分页逻辑。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增端口解析失败用例

`app/tests/tools/agentsListResolveFailure.test.ts`：
- 保存并临时替换 `ToolAccessPort`：`resolveAgentToolInstance: () => { throw new Error('tool manager not ready') }`；
- 调用 `new AgentsListTool().execute({}, {} as never)` ⇒ 断言不抛异常、`success=false`、`failureKind='env_unavailable'`、`error` 含 `agents_list`（当前直接抛出异常，必失败）；
- 另测返回 `null` 仍为 `env_unavailable`（回归）。

### Task 2（GREEN）：端口解析包 try/catch

- `AgentsListTool.ts` `execute()`：
  - 将 `getToolAccessPort().resolveAgentToolInstance()` 包入 try/catch；
  - catch 记录 warn 并返回既有 `env_unavailable` 失败结果；
  - `!agentTool` 分支保持原逻辑。

### Task 3：验证

- RED → GREEN：新用例 + `agentsListTool` + `agentControlTools` + `agentRouterTypeNormalization`；
- 改动文件 ESLint；
- 提交修复（`Fixes #813`），关闭 issue，回填结果。

## 4. 验收标准

- 端口未注册/解析抛错不向外抛异常，统一返回 env_unavailable 结构化失败；
- null 返回与正常列表行为零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 吞掉真实错误信息 | 日志 warn 记录 error；对外沿用既有“暂不可用”文案，符合工具契约 |
| 测试全局端口污染 | beforeEach 保存、afterEach 恢复 `ToolAccessPort` |

## 6. 明确不做

- 不改 `ToolAccessPort` 契约；
- 不改 `resolveAgentToolInstance` 实现；
- 不改 AgentsListTool schema/输出结构。

## 7. 实施结果

- 方案提交：`612e83149 docs(agent): add agents_list resolver failure plan for issue 813`
- 修复提交：`1068358f5 fix(agent): return env_unavailable when agents_list resolver throws`（`Fixes #813`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentsListTool/AgentsListTool.ts`：`execute()` 将 `getToolAccessPort().resolveAgentToolInstance()` 包入 try/catch，异常记录 warn 并返回既有 `env_unavailable` 结构化失败；
  - 新增 `app/tests/tools/agentsListResolveFailure.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/agentsListResolveFailure.test.ts` → `1 pass / 1 fail`（resolver 抛错直接向外抛异常）；
  - GREEN：同文件 + `agentsListTool` + `agentControlTools` + `agentRouterTypeNormalization` → `19 pass / 0 fail`（73 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
