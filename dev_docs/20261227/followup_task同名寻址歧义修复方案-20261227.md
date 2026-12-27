# followup_task 同名寻址歧义修复方案

- Issue: [#1220](https://github.com/cocosoft/Liri/issues/1220) `[bug][agent] followup_task 按名称寻址使用 find 静默命中同名首个活跃子代理，存在跨 run 误投`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `app/src/tools/agentControlTools.ts`
  - `app/tests/tools/agentControlFollowupTarget.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 多个同名活跃子代理时 followup_task 按名称静默命中第一个，可能投递到错误 run | `followup_task` 用 `find(a => a.id === agentId || a.name === agentId)` 取首个匹配，未区分 id 精确与名称多义 |

**成功标准**：优先 id 精确匹配；按 id 未命中时按名称筛选：0 个 → `AGENT_NOT_ACTIVE`，多个 → `invalid_input` + `AGENT_AMBIGUOUS` 且不调用 deliverMessage，唯一 → 原流程；权限校验/投递目标不变。

## 2. 实施原则

- 控制面地址解析 fail-closed：多义名称拒绝而非任取一个；id 精确命中优先。
- TDD：先改/写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：更新 followup 名称寻址用例

`app/tests/tools/agentControlFollowupTarget.test.ts`：
- 两个同名活跃 run `shared`（run-a/run-b）按名称 `followup_task({agentId:'shared'})` ⇒ 断言 `success=false`、`failureKind='invalid_input'`、error 含 `AGENT_AMBIGUOUS`、`delivered=[]`（当前 success=true 且投递 run-a，必失败）；
- 按 id `run-b` 精确调用仍需成功并投递 run-b（保留）。

### Task 2（GREEN）：id 优先 + 名称唯一解析

- `agentControlTools.ts` followupTask.execute：
  ```ts
  const active = backend?.getActiveAgents() ?? [];
  const byId = active.filter((a) => a.id === agentId);
  const matches = byId.length > 0 ? byId : active.filter((a) => a.name === agentId);
  if (matches.length === 0) fail AGENT_NOT_ACTIVE;
  if (matches.length > 1) fail `存在多个同名活跃子代理 ${agentId}，请使用 agentId 精确指定` invalid_input AGENT_AMBIGUOUS;
  const matched = matches[0];
  ```

### Task 3：验证

- RED → GREEN：`agentControlFollowupTarget` + `agentControlMailbox` + `agentControlResumeActive` + `agentControlResumeType` + `agentControlInterruptOwnership`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1220`），关闭 issue，回填结果。

## 4. 验收标准

- 同名多义按名称拒绝且零投递；id 精确与唯一名称保留原流程；控制面条状权限/失败用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 之前依赖“同名取第一个”的调用方 | 明确报错并提示使用 id；避免静默误投 |
| id 与 name 冲突 | id 匹配优先（byId 非空时不看 name） |

## 6. 明确不做

- 不改 backend.getActiveAgents；
- 不改 wait/interrupt/close/resume 的寻址规则；
- 不新增名称映射缓存。

## 7. 实施结果

（待回填）
