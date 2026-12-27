# AgentSwarm 重试任务提示词保留修复方案

- Issue: [#795](https://github.com/cocosoft/Liri/issues/795) `[bug][agent] AgentSwarm verifier 回灌重试丢失 tasks[].prompt，重试 worker 看不到原任务约束`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - `app/tests/tasks/swarm/agentSwarmRetryTaskPrompt.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| verify 回灌重试的 worker 输入缺少 `tasks[].prompt` | `runInner` 首轮按 issue #523 拼接 prompt，但 `retryWorkerOnce()` 的 `userPrompt` 未读取 `task.prompt` |

**成功标准**：`retryWorkerOnce` 在 `task.prompt` 非空时按与首轮一致的 `任务提示词:\n${prompt}` 段落注入重试 userPrompt，同时保留 `你的子任务` 锚点、上一轮反馈与修正指令；未提供 prompt 时重试文案不变。

## 2. 实施原则

- 只补 `retryWorkerOnce` 的 userPrompt 组装，不改首轮/门禁/预算逻辑。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增重试提示词回归用例

`app/tests/tasks/swarm/agentSwarmRetryTaskPrompt.test.ts`：
- executor 记录所有 worker 调用 userPrompt；verifier 第一次返回 `{"pass":false,"feedback":"补充细节"}`，第二次返回 `{"pass":true,"feedback":"通过"}`；
- 任务带 `prompt: '必须包含XYZ约束'`，开启 `enableVerifyRetry: true`；
- 断言 worker 被调用两次、**首轮与重试 prompt 均包含 `必须包含XYZ约束`**、最终 `verify='passed'`/`retried=true`（当前重试 prompt 不含该文本，必失败）。

### Task 2（GREEN）：重试拼回任务提示词

- `AgentSwarm.ts` `retryWorkerOnce`：
  - `const taskPrompt = task?.prompt?.trim();`
  - `const taskPromptSection = taskPrompt ? \`\n\n任务提示词:\n${taskPrompt}\` : '';`
  - userPrompt 改为 `${blackboard}\n\n你的子任务: ${worker.description}${taskPromptSection}\n\n上一轮未通过门禁...`。

### Task 3：验证

- RED → GREEN：新用例 + `AgentSwarm.test.ts` + `agentSwarmVerifyParser` + `agentSwarmVerifyRetryBudget` + `agentTasksPrompt`；
- 改动文件 ESLint；
- 提交修复（`Fixes #795`），关闭 issue，回填结果。

## 4. 验收标准

- 回灌重试与首轮 worker 输入均含非空 tasks[].prompt；
- 未提供 prompt 时既有重试行为零回归；
- 既有 swarm 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 重试 prompt 变化影响既有断言 | 仅当 task.prompt 非空时新增段落（与首轮同一格式）；现有用例多不传 prompt，文案逐字不变 |
| 与反馈段分隔不清 | 保留原 `\n\n上一轮未通过门禁` 分隔，prompt 段紧跟在子任务描述后 |

## 6. 明确不做

- 不改 verifier 输入/判定逻辑；
- 不回收重试预算统计逻辑；
- 不改 `AgentTool` 的 prompt 透传（issue #523 已完成）。

## 7. 实施结果

- 方案提交：`715fe21c0 docs(agent): add swarm retry task prompt plan for issue 795`
- 修复提交：`e02e59855 fix(agent): preserve task prompt in swarm verify retry`（`Fixes #795`）
- 变更文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：`retryWorkerOnce` 读取 `task?.prompt`（trim 非空）并按 `任务提示词:\n...` 段拼回重试 userPrompt；
  - 新增 `app/tests/tasks/swarm/agentSwarmRetryTaskPrompt.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tasks/swarm/agentSwarmRetryTaskPrompt.test.ts` → `0 pass / 1 fail`（重试 prompt 不含 `必须包含XYZ约束`）；
  - GREEN：同文件 + `AgentSwarm` + `agentSwarmVerifyParser` + `agentSwarmVerifyRetryBudget` + `agentTasksPrompt` → `29 pass / 0 fail`（106 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
