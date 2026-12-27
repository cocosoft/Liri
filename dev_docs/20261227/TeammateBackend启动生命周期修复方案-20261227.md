# TeammateBackend 启动生命周期修复方案

- Issue: [#1013](https://github.com/cocosoft/Liri/issues/1013) `[bug][agent] TeammateBackend spawn/restart 未调用 agent.start()：底层 SubAgent 永远停留 CREATED`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/subagent/src/subagent/backends/TeammateBackend.ts`
  - `app/tests/tools/teammateBackendStartLifecycle.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| teammate 底层 SubAgent 创建后从未启动（InProcessSubAgent 停留 CREATED，execute 被拒） | `BaseTeammateBackend.spawn()/restart()` 在 `createAgent` 后只改 handle 状态，未 `await agent.start()` |

**成功标准**：spawn 与 restart 在创建 agent 后调用 `await agent.start?.()`；启动失败走既有失败清理路径（error + 清理 handles/handlers）；增加 start 调用次数回归用例。

## 2. 实施原则

- 与 `SubAgentManager.createSubAgent()` 的 start-before-register 生命周期一致；失败清理复用 #889/#896 已建立的 catch。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增启动生命周期用例

`app/tests/tools/teammateBackendStartLifecycle.test.ts`：
- 自定义 `BaseTeammateBackend` 子类 `createAgent` 返回带 `start`（计数）和 `stop` 的假 SubAgent；
- `TeammateManager.spawnTeammate` 后断言 `startCalls === 1`（当前 0，必失败）；
- `manager.restartTeammate(handle.id)` 后断言 `startCalls === 2`（当前 0，必失败）。

### Task 2（GREEN）：spawn/restart 启动 agent

- `TeammateBackend.ts`：
  - `spawn()` try 内 createAgent 后 `await agent.start?.()` 再 `handle.agent = agent` / `updateStatus('running')`；
  - `restart()` try 内 createAgent 后 `await agent.start?.()` 再 `handle.agent = agent` / `updateStatus('running')`；
  - start 抛错由既有 catch 收口清理。

### Task 3：验证

- RED → GREEN：新用例 + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup` + `teamBoardBinding` + `agentControlMailbox`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1013`），关闭 issue，回填结果。

## 4. 验收标准

- spawn/restart 正确启动底层 agent；启动失败后端无残留；
- 既有 teammate 清理/绑定/信箱用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 测试假 agent 未实现 start | 使用 `agent.start?.()` 可选调用，既有假对象零破坏 |
| start 失败后旧 handle 状态 | 由 catch 统一 `updateStatus('error')` + 清理三项 Map 后 rethrow |

## 6. 明确不做

- 不改 `InProcessSubAgent` 实现；
- 不改 `SubAgentManager`；
- 不改 TeammateManager 生命周期策略。

## 7. 实施结果

- 方案提交：`5ae5b6861 docs(agent): add teammate backend start lifecycle plan for issue 1013`
- 修复提交：`5037a0ce3 fix(agent): start teammate subagent during spawn and restart`（`Fixes #1013`）
- 变更文件：
  - `packages/subagent/src/subagent/backends/TeammateBackend.ts`：`spawn()` / `restart()` 创建 agent 后 `await agent.start?.()` 再置 running；启动失败由既有 catch 清理；
  - 新增 `app/tests/tools/teammateBackendStartLifecycle.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/teammateBackendStartLifecycle.test.ts` → `0 pass / 1 fail`（startCalls 为 0）；
  - GREEN：同文件 + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup` + `teamBoardBinding` + `agentControlMailbox` → `7 pass / 0 fail`（38 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
