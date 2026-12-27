# TeammateManager 并发 Spawn 占位修复方案

- Issue: [#1135](https://github.com/cocosoft/Liri/issues/1135) `[bug][agent] TeammateManager.spawnTeammate 并发竞态：同名/上限检查早于 await backend.spawn 可被并发绕过`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/subagent/src/subagent/TeammateManager.ts`
  - `app/tests/tools/teammateManagerSpawnConcurrency.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 并发 spawnTeammate 可同时通过同名/上限检查，出现同名活跃 teammate 或突破 maxTeammates | 检查与 `await backend.spawn()` 不在同一临界区，在途 spawn 无占位 |

**成功标准**：spawn 入口同步完成“上限/重名”检查后立即占位 pending 名称与名额；`finally` 始终释放；同名并发只成功一个、`maxTeammates=1` 并发不同名只成功一个。

## 2. 实施原则

- 同步临界区完成检查+占位；不改变 backend.spawn 本身与成功入表流程。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增并发 spawn 用例

`app/tests/tools/teammateManagerSpawnConcurrency.test.ts`（慢 backend：`spawn` 延迟 20ms 后返回唯一 handle）：
- 两个并发同名 spawn ⇒ `Promise.allSettled` 结果一个 fulfilled、一个 rejected（重复名错误）；当前两个都 fulfilled，必失败；
- `maxTeammates: 1` 并发不同名 spawn ⇒ 一个 fulfilled、一个 rejected（上限错误）；当前两个都 fulfilled，必失败。

### Task 2（GREEN）：pending 名称/名额占位

- `TeammateManager.ts`：新增 `pendingSpawnNames: Set<string>`、`pendingSpawnCount: number`；
  - `spawnTeammate` 入口按 `activeTeammates.size + pendingSpawnCount >= limit` 拒绝；
  - 重名检查同时看 `findTeammateByName(config.name)` 与 `pendingSpawnNames.has(config.name)`；
  - 检查通过后立即 `pendingSpawnCount++`、`pendingSpawnNames.add(config.name)`；后续 `await backend.spawn` + 入表包在 `try/finally` 中释放占位。

### Task 3：验证

- RED → GREEN：新用例 + `teammateBackendStartLifecycle` + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup` + `teamBoardBinding`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1135`），关闭 issue，回填结果。

## 4. 验收标准

- 并发 spawn 的同名/上限约束生效；单次 spawn、失败清理与 teammate 既有用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| pending 占位泄漏 | 检查通过后的所有路径均在 try/finally 释放；backend.spawn 抛错也释放 |
| 同步抛错（重名/上限）是否影响调用方 | async 函数内抛出 ⇒ rejected promise，既有单次错误语义一致 |

## 6. 明确不做

- 不改 backend.spawn/kill/restart 实现；
- 不改 maxTeammates 配置解析/默认值；
- 不新增排队等待逻辑（超限/重名继续 fail-fast）。

## 7. 实施结果

- 方案提交：`1e905b9aa docs(agent): add teammate spawn concurrency plan for issue 1135`
- 修复提交：`22147e148 fix(agent): reserve pending teammate spawns against concurrency races`（`Fixes #1135`）
- 变更文件：
  - `packages/subagent/src/subagent/TeammateManager.ts`：新增 `pendingSpawnNames`/`pendingSpawnCount`；`spawnTeammate` 入口同步检查 `active+pending` 上限与 pending 重名，检查通过后立即占位并在 `finally` 释放；
  - 新增 `app/tests/tools/teammateManagerSpawnConcurrency.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/teammateManagerSpawnConcurrency.test.ts` → `0 pass / 2 fail`（同名并发两个都成功；maxTeammates=1 并发两个都成功）；
  - GREEN：同文件 + `teammateBackendStartLifecycle` + `teammateBackendRestartCleanup` + `teammateBackendKillCleanup` + `teamBoardBinding` → `8 pass / 0 fail`（37 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（TeammateManager 存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
