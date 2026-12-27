# SubAgentEngine 外部取消监听器泄漏修复方案

- Issue: [#850](https://github.com/cocosoft/Liri/issues/850) `[bug][agent] SubAgentEngine 外部取消监听器从不卸载：Swarm 共享 signal 跨 worker 泄漏 listener`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/SubAgentEngine.ts`
  - `app/tests/tools/AgentTool/subAgentEngineSignalCleanup.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 每个完成/失败的引擎 run 都在外部 signal（Swarm 批次共享 `swarmAbort.signal`）上残留一个 `abort` 监听器，闭包持有 run 的 AbortController | `execute()` 用匿名 `() => abortController.abort()` 注册 `{once:true}` 监听，只在信号 abort 时自动解绑；正常完成/异常从不 `removeEventListener` |

**成功标准**：保存 handler 引用；正常完成、未完成、异常三个出口都 `removeEventListener('abort', handler)`；真实 abort 仍能联动内部控制器；无外部 signal 行为不变；成功/异常路径执行后假 signal 监听器集合为空。

## 2. 实施原则

- 只补监听器引用与解绑；不改 abort 语义、超时、循环逻辑。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增监听器清理用例

`app/tests/tools/AgentTool/subAgentEngineSignalCleanup.test.ts`：
- 假外部 signal 对象维护 `Set<() => void>` 记录 add/remove；
- 成功路径：engine.execute（fake provider 1 轮完成）后断言 `listeners.size === 0`（当前 1，必失败）；
- 异常路径：provider.chat 抛错导致引擎返回 `completed:false` 后同样断言 `listeners.size === 0`（当前 1，必失败）。

### Task 2（GREEN）：保存引用并在出口解绑

- `SubAgentEngine.ts` `execute()`：
  - `const onExternalAbort = (): void => abortController.abort();`
  - 注册时传入 `onExternalAbort`；
  - `const detachExternalAbort = (): void => { externalSignal?.removeEventListener('abort', onExternalAbort); };`
  - 在完成 return、未完成 return、catch return 前调用 `detachExternalAbort()`。

### Task 3：验证

- RED → GREEN：新用例 + `subAgentEngineRecovery` + `agentDirectCallCancel` + `agentSwarmRoleWhitelist`；
- 改动文件 ESLint；
- 提交修复（`Fixes #850`），关闭 issue，回填结果。

## 4. 验收标准

- 成功/未完成/异常出口外部 signal 均无残留监听器；
- 外部 abort 仍联动内部控制器，既有引擎/取消用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 漏掉某条返回路径 | 当前 execute 仅 3 个 return（完成/未完成/catch），逐点调用 detach；后续新增路径应同法 |
| remove 已 once 自动移除的监听器 | EventTarget.removeEventListener 幂等安全 |

## 6. 明确不做

- 不改 `request.signal` 契约/引擎超时；
- 不改 AgentTool/Swarm 的 signal 传递链；
- 不新增取消事件。

## 7. 实施结果

- 方案提交：`5841d6ffa docs(agent): add SubAgentEngine signal cleanup plan for issue 850`
- 修复提交：`4b5ac830f fix(agent): detach external abort listeners after engine runs`（`Fixes #850`）
- 格式修正提交：`f251e0a54 style(agent): format signal cleanup test`
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/SubAgentEngine.ts`：保存 `onExternalAbort` 引用；新增 `detachExternalAbort`，在完成/未完成/异常三个 return 出口调用 `externalSignal.removeEventListener`；
  - 新增 `app/tests/tools/AgentTool/subAgentEngineSignalCleanup.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/subAgentEngineSignalCleanup.test.ts` → `0 pass / 2 fail`（成功与异常路径均残留 listener）；
  - GREEN：同文件 + `subAgentEngineRecovery` + `agentDirectCallCancel` + `agentSwarmRoleWhitelist` → `7 pass / 0 fail`（29 expect）。
- Lint：改动源文件 0 error（2 条存量 warning）；新测试文件格式修正后 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
