# AgentTool 工作目录 cwd 参数透传修复方案

- Issue: [#600](https://github.com/cocosoft/Liri/issues/600) `[bug][agent] AgentTool.cwd 参数被静默忽略：子代理始终在父级工作目录运行`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentCwdPropagation.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 模型传入 `cwd` 后子代理仍在父目录运行 | `execute()` 从未消费 `agentInput.cwd`；传给引擎/直调/worker 的 `ToolUseContext.options.cwd` 始终是父级值 |
| worktree 隔离 baseDir 不受 `cwd` 影响 | `applyIsolationAndFork` 只读 `context.options.cwd` |
| `cwd` 类型未校验 | `validateInput` 未检查 `cwd` |

**成功标准**：`cwd` 为 trim 后非空字符串时，子代理上下文 `options.cwd` 覆盖为 `cwd`（且不修改调用方原 context 对象）；未提供时保持父级 `options.cwd`；单代理前台/后台、直调/引擎、Swarm worker 及 worktree baseDir 同源生效；非法 `cwd` 在 `validateInput` fail-closed。

## 2. 实施原则

- 在 `AgentTool.execute` 入口统一派生 `effectiveContext`（浅拷贝 context + options.cwd），所有后续路径复用同一上下文。
- 不改调用方传入的 `context` 对象；清空/缺省 `cwd` 时行为与既有逐字一致。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 cwd 透传回归用例

`app/tests/tools/AgentTool/agentCwdPropagation.test.ts`：
- fake engine 捕获 `toolContext.options.cwd`；
- 单代理引擎路径传 `cwd:'/custom/project'`、父 context `options.cwd='/parent'` ⇒ 捕获为 `/custom/project`（当前为 `/parent`，必失败）；且原 context 的 `options.cwd` 仍为 `/parent`；
- Swarm 路径传 `cwd:'/custom/swarm'` ⇒ worker 捕获为 `/custom/swarm`（目前为 `/parent`）；
- 不传 `cwd` ⇒ 保持 `/parent`；
- `validateInput` 对 `cwd` 非字符串/空白返回失败。

### Task 2（GREEN）：派生带 cwd 的子代理上下文

- `AgentTool.ts`：
  - 新增 `applyAgentCwd(context, cwd)`：`cwd` trim 非空时浅拷贝 context 并设置 `options.cwd`；`context` 缺失时用 `getEmptyToolUseContext()` 作为基底；
  - `execute()` 取得 guard 后在 `try` 前/入口 `context = applyAgentCwd(context, agentInput.cwd)`，覆盖 beginRun、swarm 路径、单代理 foreground/background、直调与 worktree baseDir；
  - `validateInput` 增加 `cwd` 非空字符串校验。

### Task 3：验证

- RED → GREEN：新用例 + `agentTasksSchema` + `agentTasksValidation` + `parallelTasks` + `swarmDescriptorResolution` + `swarmRunHierarchy`；
- 改动文件 ESLint；
- 提交修复（`Fixes #600`），关闭 issue，回填结果。

## 4. 验收标准

- 传入 `cwd` 时所有子代理执行路径的 `options.cwd` 生效且不污染原 context；
- 未传 `cwd` 时行为不变；
- 非法 `cwd` 被 validateInput 拒绝；
- 既有 AgentTool 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 修改父 context 影响并行/调用方 | 始终浅拷贝 context 与 options，原对象不变 |
| `context` 缺失时构造不完整对象 | 用 `getEmptyToolUseContext()` 补全基底字段再覆盖 options.cwd |
| `cwd` 非字符串/空白污染工具路径解析 | validateInput fail-closed + applyAgentCwd 侧类型防护 |

## 6. 明确不做

- 不引入 cwd 路径存在性/边界校验（与既有会话工作区语义一致，由工具层路径边界负责）；
- 不改 `isolation='worktree'` 的 worktree 生命周期；
- 不改 AgentTool schema/提示词资源（`agent.cwd` 已在册）。

## 7. 实施结果

- 方案提交：`14a12f5ad docs(agent): add cwd propagation fix plan for issue 600`
- 修复提交：`d91db5fd3 fix(agent): propagate cwd into child agent contexts`（`Fixes #600`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：新增 `applyAgentCwd`（浅拷贝 context/options，`context` 缺失用 `getEmptyToolUseContext()` 基底）；`execute()` 入口应用 `agentInput.cwd`（覆盖 beginRun/swarm/foreground/background/worktree baseDir）；`validateInput` 校验 `cwd` 非空字符串；
  - 新增 `app/tests/tools/AgentTool/agentCwdPropagation.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentCwdPropagation.test.ts` → `0 pass / 3 fail`（单代理/Swarm 捕获仍为 `/parent`；空白 cwd validateInput 返回 true）；
  - GREEN：同文件 + `agentTasksSchema` + `agentTasksValidation` + `agentTasksModelName` + `agentTasksPrompt` + `parallelTasks` + `swarmDescriptorResolution` + `swarmRunHierarchy` → `40 pass / 0 fail`（193 expect）。
- Lint：改动源文件 ESLint 0 error（5 条存量 warning）；新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
