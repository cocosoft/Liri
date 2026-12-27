# TeammateBackend 停止失败清理修复方案

- Issue: [#896](https://github.com/cocosoft/Liri/issues/896) `[bug][agent] TeammateBackend.kill 失败时未清理后端句柄/处理器：stop 抛错留下孤儿 handle`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/subagent/src/subagent/backends/TeammateBackend.ts`
  - `app/tests/tools/teammateBackendKillCleanup.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| kill 时旧 agent `stop()` 抛错，Manager 已移除但后端 handle/handlers 残留 | `BaseTeammateBackend.kill()` catch 只 `updateStatus('error')` 未清理 Map |

**成功标准**：kill 失败时先 `updateStatus('error')`，再删除 `handles/messageHandlers/statusHandlers` 后 rethrow；失败后 Manager 计数 0 且后端 handles 为空；成功 kill 行为不变。

## 2. 实施原则

- 与 `spawn()` / `restart()` 失败清理口径一致；只改 `kill()` catch 分支。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 kill 失败清理用例

`app/tests/tools/teammateBackendKillCleanup.test.ts`：
- 自定义 `BaseTeammateBackend` 子类，`createAgent` 返回 `stop: async () => { throw new Error('stop failed') }`，暴露 `handleCount()`；
- Manager 注册、spawn 成功后 `killTeammate` reject（含 `stop failed`）；
- 断言 manager.getTeammateCount() === 0 且 backend.handleCount() === 0（当前 1，必失败）。

### Task 2（GREEN）：kill 失败清理 Map

- `TeammateBackend.ts` `BaseTeammateBackend.kill()` catch：
  `updateStatus(handle,'error'); handles.delete; messageHandlers.delete; statusHandlers.delete; throw error;`。

### Task 3：验证

- RED → GREEN：新用例 + `teammateBackendRestartCleanup` + `teamBoardBinding` + `agentControlMailbox`；
- 改动文件 ESLint；
- 提交修复（`Fixes #896`），关闭 issue，回填结果。

## 4. 验收标准

- kill 失败后 Manager/后端均无残留；
- kill 成功路径与既有 teammate 功能零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| stop 失败但底层 agent 仍可能存活 | Manager 已 fail-closed 移除寻址；后端清理防止孤儿句柄永久残留（与 #889 一致） |
| 成功路径重复删除 | 原成功路径清理保持原样 |

## 6. 明确不做

- 不改 `TeammateManager` 状态回调；
- 不改 `spawn()`/`restart()` 已修复逻辑；
- 不重试 stop。

## 7. 实施结果

（待回填）
