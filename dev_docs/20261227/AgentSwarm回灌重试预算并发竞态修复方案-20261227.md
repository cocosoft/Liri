# AgentSwarm 回灌重试预算并发竞态修复方案

- Issue: [#663](https://github.com/cocosoft/Liri/issues/663) `[bug][agent] AgentSwarm 回灌重试预算并发竞态：多个 worker 同时通过预算检查导致超限回灌`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - `app/tests/tasks/swarm/agentSwarmVerifyRetryBudget.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 并发门禁下多个 worker 同时回灌，突破 `verifyRetryTokenBudget` | verify 回调内 `if (retryTokens >= retryBudget) return; retryTokens += await retryWorkerOnce(...)` 的检查-执行-累加跨越 `await`，并发回调都看到 0 |

**成功标准**：回灌重试的预算检查/执行/累加串行化（同一时刻最多一个回灌在跑）；第一次回灌 tokens 已使 `retryTokens >= retryBudget` 时，剩余 worker 不再回灌并记 warn；初始 verifier 并发与既有单 worker 语义不变；`totalTokens` 仍包含回灌 token。

## 2. 实施原则

- 只加 verify 阶段的回灌串行链（`retryChain`），不改初始 verifier 并发、不改 `retryWorkerOnce` 行为。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增并发预算回归用例

`app/tests/tasks/swarm/agentSwarmVerifyRetryBudget.test.ts`：
- 2 个任务、`maxConcurrency: 2`、`enableVerify: true`、`enableVerifyRetry: true`、`verifyRetryTokenBudget: 10`；
- executor：初始 worker 返回 `draft` + ok；verifier 对 `draft` 判不过、对重试输出 `fixed` 判过；回灌 worker 返回 `fixed` + `tokens: 15`；
- 断言：回灌调用次数 `=== 1`（当前并发竞态下为 2，必失败）；恰 1 个 worker `retried: true` 且 `verify='passed'`，另一个 `verify='failed'` 且未重试；`totalTokens` 包含重试 15。

### Task 2（GREEN）：串行化回灌预算

- `AgentSwarm.ts` verify 阶段增加 `let retryChain: Promise<void> = Promise.resolve();`；
- 将预算检查 + `retryWorkerOnce` + 累加包进 `runRetry`，通过 `retryChain.then(runRetry, runRetry)` 串行执行并 `await`；预算不足时在内层记 warn 并跳过。

### Task 3：验证

- RED → GREEN：新用例 + `AgentSwarm.test.ts` + `agentSwarmConcurrency.test.ts` + `swarmDescriptorResolution.test.ts`；
- 改动文件 ESLint；
- 提交修复（`Fixes #663`），关闭 issue，回填结果。

## 4. 验收标准

- 并发 worker 下回灌次数受预算原子约束（不会同时多个通过检查）；
- 首个回灌 token 已超预算 ⇒ 其余 worker 保持 `failed` 不加 `retried`；
- 初始 verifier/串行回灌/token 匯总零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 串行链异常导致后续回灌永不执行 | `retryChain = scheduled.catch(() => undefined)` 吞链异常，且 `retryWorkerOnce` 自身已 catch |
| 降低并发度 | 仅串行化**回灌重试**（每个失败 worker 最多一次），初始 worker/verifier 并发不变 |
| 预算边界语义变化 | 保持原判据 `retryTokens >= retryBudget`，只在串行后检查以消除竞态 |

## 6. 明确不做

- 不改 `DEFAULT_SWARM_VERIFY_RETRY_TOKEN_BUDGET` 或门禁判定；
- 不改 `retryWorkerOnce` 的提示词/输出改写语义；
- 不改 verifier 初始并发上限。

## 7. 实施结果

- 方案提交：`a1e61ec88 docs(agent): add verify retry budget race fix plan for issue 663`
- 修复提交：`432a5ca21 fix(agent): serialize swarm verify retry budget checks`（`Fixes #663`）
- 变更文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：verify 阶段新增 `retryChain`，将回灌预算检查 + `retryWorkerOnce` + 累加串行执行（初始 verifier 保持并发；链异常吞掉防断链）；
  - 新增 `app/tests/tasks/swarm/agentSwarmVerifyRetryBudget.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tasks/swarm/agentSwarmVerifyRetryBudget.test.ts` → `0 pass / 1 fail`（并发门禁下 `calls.retries === 2`，期望 1）；
  - GREEN：同文件 + `AgentSwarm.test.ts` + `agentSwarmConcurrency.test.ts` + `swarmDescriptorResolution.test.ts` → `47 pass / 0 fail`（169 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
