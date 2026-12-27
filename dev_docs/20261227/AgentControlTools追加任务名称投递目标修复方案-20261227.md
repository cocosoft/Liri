# AgentControlTools 追加任务名称投递目标修复方案

- Issue: [#670](https://github.com/cocosoft/Liri/issues/670) `[bug][agent] followup_task 按名称匹配后仍用原名称投递，重名/跨租户时可能投递到未校验的另一个活跃 run`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `app/src/tools/agentControlTools.ts`
  - `app/tests/tools/agentControlFollowupTarget.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 校验用 `matched.id`、投递用原始 name，可能投错信箱 | `followup_task` 调 `deps.deliverMessage(agentId, ...)` 传原始入参；默认投递链再按 name 在未租户过滤的活跃表中找首个匹配 |

**成功标准**：followup_task 仍支持按 id/name 定位活跃 run，但权限校验通过后统一以 `matched.id` 投递并回填 `data.agentId = matched.id`；按 id 调用与失败语义不变。

## 2. 实施原则

- 最小修正控制面到投递的标识传递；不改 `AgentTool.deliverMessage` 或 `deliverToMailbox` 语义。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增名称寻址投递目标用例

`app/tests/tools/agentControlFollowupTarget.test.ts`：
- fake backend 活跃列表含两个同名 run（`run-a`/`run-b` 均 name=`shared`），`deliverMessage` 捕获目标 id；
- 调用 `followup_task.execute({ agentId: 'shared', prompt: 'next' })` ⇒ 成功、投递目标必须是 `run-a`（当前传 `shared`，必失败）、`data.agentId === 'run-a'`；
- 按 id 调用 ⇒ 相同目标（零回归）。

### Task 2（GREEN）：统一投递目标为 matched.id

- `agentControlTools.ts` `followup_task`：
  - `deps.deliverMessage(matched.id, prompt, context)`；
  - 返回 `ok('followup_task', { agentId: matched.id, delivered: true, queued: result.queued }, ...)`。

### Task 3：验证

- RED → GREEN：新用例 + `agentControlTools` + `agentControlMailbox` + `agentControlResumeType`；
- 改动文件 ESLint；
- 提交修复（`Fixes #670`），关闭 issue，回填结果。

## 4. 验收标准

- 名称寻址时实际投递目标 = 校验通过的 `matched.id`；
- 按 id 调用/非活跃/权限拒绝行为不变；
- 相关控制面用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 返回的 agentId 从入参名变为规范 id | 更准确表达实际收件 run；既有按 id 调用返回不变 |
| 依赖 TeammateManager 按名称回退的场景 | 仅当活跃列表已命中时使用；未命中仍走原失败分支 |

## 6. 明确不做

- 不改 `AgentTool.deliverMessage`/`deliverToMailbox` 的查找策略；
- 不为 `wait_agent` 增加名称寻址。

## 7. 实施结果

（待回填）
