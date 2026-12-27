# AgentSwarm 编排 tasks[].prompt 透传修复方案

- Issue: [#523](https://github.com/cocosoft/Liri/issues/523) `[bug][agent] Swarm 并行编排丢弃 tasks[].prompt：worker 只收到黑板+description，详细子任务提示词不可见`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tasks/src/tasks/swarm/AgentSwarm.ts`
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`
  - `app/tests/tools/AgentTool/agentTasksPrompt.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `tasks[].prompt` 被静默丢弃 | `swarmPath.ts` 的 `swarmTasks` 只映射 `id/description/agentType`，未透传 `SubTask.prompt`；`AgentSwarm` 的 `SwarmWorkerTask` 也无 `prompt` 字段，worker `userPrompt` 仅拼 `description` |

**成功标准**：`AgentTool.tasks[].prompt` 经 `swarmTasks` → `SwarmWorkerTask.prompt` → worker `userPrompt` 完整到达引擎；保留既有黑板 + `你的子任务: <description>` 行兼容现有解析；缺省 `prompt` 时输出逐字不变。

## 2. 实施原则

- 只补逐任务提示词透传，不改 worker 调度/门禁/汇总行为。
- 向后兼容：追加段不破坏既有 `你的子任务:` 锚点与测试正则。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增端到端透传用例

`app/tests/tools/AgentTool/agentTasksPrompt.test.ts`：
- 注入 fake engine 捕获 `messages[0].content`；
- `AgentTool.execute` 传入带 `prompt: 'DETAILED-TASK-PROMPT-523'` 的 tasks；
- 断言捕获的 `userPrompt` 同时包含 `你的子任务: 简短描述` 与 `DETAILED-TASK-PROMPT-523`（当前只含前者，必失败）。

### Task 2（GREEN）：透传 prompt 到 worker 提示词

- `packages/tasks/src/tasks/swarm/AgentSwarm.ts`：
  - `SwarmWorkerTask` 增加可选 `prompt?: string`；
  - `runInner` 组装 worker `userPrompt` 时：存在非空 `prompt` 则追加 `\n\n任务提示词:\n${prompt}`（缺省保持原串不变）。
- `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`：
  - `swarmTasks` 映射补 `prompt: t.prompt`。

### Task 3：验证

- RED → GREEN：新用例 + `AgentSwarm.test.ts` + `parallelTasks.test.ts` + `swarmDescriptorResolution.test.ts`；
- 改动文件 ESLint；
- 提交修复（`Fixes #523`），关闭 issue，回填结果。

## 4. 验收标准

- 带 `prompt` 的 tasks 其提示词出现在 worker 输入中；
- 缺省/空白 `prompt` 时 worker 输入与既有逐字一致；
- 既有 swarm/AgentTool 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 追加段破坏既有 `你的子任务:` 解析 | 保留原行不变，追加独立段，仅用换行分隔 |
| 空白 prompt 产生空段 | 仅 `prompt.trim()` 非空时追加 |
| 共享任务对象被改写 | 仅读取，不修改 `AgentSwarmOptions.tasks` |

## 6. 明确不做

- 不改 `SwarmExecutorParams` 结构；
- 不改 verifier / synthesizer 提示词；
- 本次不处理 `tasks[].name` / `tasks[].model`（另行跟踪）。

## 7. 实施结果

（待回填）
