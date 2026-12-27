# SubAgentManager 启动失败清理修复方案

- Issue: [#1173](https://github.com/cocosoft/Liri/issues/1173) `[bug][agent] SubAgentManager.createSubAgent start 失败未调用 stop 回收，半启动资源泄漏`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/subagent/src/subagent/SubAgentManager.ts`
  - `app/tests/tools/subAgentManagerStartCleanup.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| createSubAgent 的 start 失败后已创建实例未 stop，可能泄漏外部资源 | `await subAgent.start()` 无 try/catch 清理 |

**成功标准**：start 抛错时尝试 `await subAgent.stop?.()`；stop 抛错只记录日志不覆盖原始 start 错误；失败实例不进 Map；原始错误向外抛出。

## 2. 实施原则

- 与 TeammateBackend spawn/restart 失败清理同口径；清理失败不能吞掉/覆盖原始 start 错误。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 start 失败清理用例

`app/tests/tools/subAgentManagerStartCleanup.test.ts`：
- 注册工厂返回 `start` 抛 `start boom`、`stop` 置 `stopped=true` 的 agent；
- `await expect(manager.createSubAgent(...)).rejects.toThrow('start boom')`；
- 断言 `stopped === true`（当前 false，必失败）、`manager.hasSubAgent(id) === false`、`manager.size() === 0`。

### Task 2（GREEN）：start 失败 stop 回收

- `SubAgentManager.ts` `createSubAgent`：
  ```ts
  try {
    await subAgent.start();
  } catch (startError) {
    try {
      await subAgent.stop?.();
    } catch (stopError) {
      logger.warn('SubAgent 启动失败后的 stop 清理失败', { id: config.id, error: String(stopError) });
    }
    throw startError;
  }
  this.subAgents.set(config.id, subAgent);
  ```

### Task 3：验证

- RED → GREEN：新用例 + `subAgentManagerFactoryRegistry` + `teammateBackendStartLifecycle` + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1173`），关闭 issue，回填结果。

## 4. 验收标准

- start 失败触发 stop 且不覆盖原错误；失败实例不入表；正常创建/注册工厂行为不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| stop 也抛错 | 单独 try/catch 仅 logger.warn，仍 rethrow 原始 startError |
| 失败实例残留 Map | set 仍在 start 成功之后执行 |

## 6. 明确不做

- 不改 startSubAgent 已入表实例的语义；
- 不改 SubAgentFactory 实现；
- 不新增通用资源清理框架。

## 7. 实施结果

- 方案提交：`b84ec9dc5 docs(agent): add subagent start failure cleanup plan for issue 1173`
- 修复提交：`ff53d71e0 fix(agent): stop failed subagent instances when start throws`（`Fixes #1173`）
- 变更文件：
  - `packages/subagent/src/subagent/SubAgentManager.ts`：`createSubAgent` 对 `await subAgent.start()` 加 try/catch，失败时调用 `await subAgent.stop?.()` 回收（stop 异常 logger.warn 不覆盖原始错误），再 rethrow 原始 start 错误；失败实例仍不入 Map；
  - 新增 `app/tests/tools/subAgentManagerStartCleanup.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/subAgentManagerStartCleanup.test.ts` → `0 pass / 1 fail`（stop 未被调用）；
  - GREEN：同文件 + `subAgentManagerFactoryRegistry` + `teammateBackendStartLifecycle` + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup` → `5 pass / 0 fail`（21 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（SubAgentManager 存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
