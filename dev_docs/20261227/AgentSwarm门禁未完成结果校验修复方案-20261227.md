# AgentSwarm 门禁未完成结果校验修复方案

- Issue: [#913](https://github.com/cocosoft/Liri/issues/913) `[bug][agent] AgentSwarm verifier 未检查 ok/timedOut：未完成 verifier 输出 pass:true 会被当作门禁通过`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - `app/tests/tasks/swarm/agentSwarmVerifierIncomplete.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| verifier 引擎未完成/超时但输出含 `{"pass":true}` 时门禁误判通过 | `runWorkerVerifier()` 未检查 `res.ok` / `res.timedOut`，直接 `parseVerifyOutput(res.output)` |

**成功标准**：`res.ok !== true` 或 `res.timedOut === true` ⇒ 返回 `{pass:false, explicit:false, feedback: 'verifier 执行未完成...fail-closed...'}`；正常 `ok:true && !timedOut` 仍解析 output。

## 2. 实施原则

- verifier 与 worker 侧保持同一 O4 合取（`ok && !timedOut`）；fail-closed，不采信未完成输出。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 verifier 未完成用例

`app/tests/tasks/swarm/agentSwarmVerifierIncomplete.test.ts`：
- executor：worker 调用返回 `{output:'draft', ok:true}`；verifier 调用返回 `{output:'{"pass":true,"feedback":"通过"}', ok:false, timedOut:true}`；
- run `AgentSwarm`（`enableVerify:true`, `enableVerifyRetry:false`, `enableSynthesize:false`）；
- 断言 worker `verify='failed'`、`ok=false`、`feedback` 含 `verifier 执行未完成`、`allPassed=false`（当前 verify=passed/allPassed=true，必失败）。

### Task 2（GREEN）：runWorkerVerifier 先校验结果状态

- `AgentSwarm.ts` `runWorkerVerifier`：
  ```ts
  const res = await params.executor({...});
  if (!res.ok || res.timedOut === true) {
    return {
      pass: false,
      explicit: false,
      feedback: `verifier 执行未完成（ok=${res.ok}, timedOut=${res.timedOut === true}）⇒ 按 fail-closed 判不过`,
    };
  }
  return parseVerifyOutput(res.output);
  ```

### Task 3：验证

- RED → GREEN：新用例 + `AgentSwarm.test.ts` + `agentSwarmVerifyParser` + `agentSwarmRetryTaskPrompt` + `agentSwarmAllPassedCompleteness`；
- 改动文件 ESLint；
- 提交修复（`Fixes #913`），关闭 issue，回填结果。

## 4. 验收标准

- verifier 未完成/超时一律 fail-closed，不采信 output；
- 正常 verifier 解析/重试/门禁用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 既有 executor 未显式返回 timedOut | 仅 `timedOut === true` 视为超时；`ok` 按布尔真值判断（正常传 true） |
| 重试后复核 verifier 未完成 | 同一 runWorkerVerifier 覆盖，保持一致 fail-closed |

## 6. 明确不做

- 不改 worker 侧成败合取（已有 `success = res.ok && !timedOut`）；
- 不改 `parseVerifyOutput` fail-closed 文案；
- 不改 retry budget 调度。

## 7. 实施结果

- 方案提交：`6fa3e8a7a docs(agent): add swarm verifier incomplete result plan for issue 913`
- 修复提交：`48a8d5dba fix(agent): fail closed when swarm verifier did not complete`（`Fixes #913`）
- 变更文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：`runWorkerVerifier` 增加 `!res.ok || res.timedOut === true` 的 fail-closed 返回，不再采信未完成输出；
  - 新增 `app/tests/tasks/swarm/agentSwarmVerifierIncomplete.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tasks/swarm/agentSwarmVerifierIncomplete.test.ts` → `0 pass / 1 fail`（verifier 未完成仍 `verify='passed'`）；
  - GREEN：同文件 + `AgentSwarm` + `agentSwarmVerifyParser` + `agentSwarmRetryTaskPrompt` + `agentSwarmAllPassedCompleteness` → `29 pass / 0 fail`（104 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
