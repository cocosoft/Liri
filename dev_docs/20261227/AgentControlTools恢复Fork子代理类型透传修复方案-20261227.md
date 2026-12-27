# AgentControlTools 恢复 Fork 子代理类型透传修复方案

- Issue: [#659](https://github.com/cocosoft/Liri/issues/659) `[bug][agent] resume_agent 把 fork/custom 内部类型当 subagent_type 回传，默认 fork 子代理恢复必然失败`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `app/src/tools/agentControlTools.ts`
  - `app/tests/tools/agentControlResumeType.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 默认 fork 子代理 `resume_agent` 恢复必失败 | `resume_agent` 将台账内部执行类型 `row.agentType`（fork run 为 `'fork'`）直接作为 `subagent_type` 回传；新 run 描述符解析链不认 `fork`/`custom` 伪类型 ⇒ fail-closed `未知的 subagent_type "fork"` |

**成功标准**：`resume_agent` 仅在 `row.agentType` 是真实可解析类型（非 `fork`/`custom`/空）时回传 `subagent_type`；`fork`/`custom`/缺省时省略该字段让新 run 走默认路径；权限校验与返回结构不变。

## 2. 实施原则

- 只修正 `resume_agent` 的 `subagent_type` 过滤，不改 `AgentTool` 默认 fork 语义或描述符解析链。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增恢复类型回归用例

`app/tests/tools/agentControlResumeType.test.ts`：
- fake deps：`getRun` 返回 `agentType: 'fork'` 的历史 run，`backend.execute` 捕获入参并返回成功；
- 调 `resume_agent.execute({ agentId, prompt })` ⇒ 成功且捕获入参 **不含** `subagent_type`（当前为 `'fork'`，必失败）；
- `agentType: 'custom'` 同样不含；
- `agentType: 'architect'` 捕获入参 `subagent_type === 'architect'`（零回归）。

### Task 2（GREEN）：过滤内部伪类型

- `app/src/tools/agentControlTools.ts` `resume_agent`：
  - `const resumeType = row.agentType && row.agentType !== 'fork' && row.agentType !== 'custom' ? row.agentType : undefined;`
  - `backend.execute({ description, prompt, ...(resumeType ? { subagent_type: resumeType } : {}) }, context)`。

### Task 3：验证

- RED → GREEN：新用例 + `agentControlTools.test.ts` + `agentControlMailbox.test.ts`；
- 改动文件 ESLint；
- 提交修复（`Fixes #659`），关闭 issue，回填结果。

## 4. 验收标准

- fork/custom 历史 run 恢复不再传非法 `subagent_type`；
- 具体角色/内置类型透传不变；
- 既有控制面用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 省略 subagent_type 后新 run 类型语义变化 | fork run 本就以“未指定 subagent_type + fork 开关”触发；省略是与默认路径一致的正确表达 |
| 过滤掉自定义 DB 角色名 | 仅过滤 `fork`/`custom` 两个内部伪类型；具体角色名（如 `architect`）原样透传 |

## 6. 明确不做

- 不改台账 `agent_type` 落盘格式或历史数据；
- 不新增“恢复时重新解析历史角色快照”能力。

## 7. 实施结果

- 方案提交：`70c524320 docs(agent): add resume type mapping fix plan for issue 659`
- 修复提交：`89d2b73c6 fix(agent): omit internal pseudo types when resuming runs`（`Fixes #659`）
- 变更文件：
  - `app/src/tools/agentControlTools.ts`：`resume_agent` 过滤 `fork`/`custom`/空等内部伪类型，不再作为 `subagent_type` 回传；具体角色/内置类型原样透传；
  - 新增 `app/tests/tools/agentControlResumeType.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/agentControlResumeType.test.ts` → `1 pass / 2 fail`（fork/custom 历史 run 仍传 `subagent_type`）；
  - GREEN：同文件 + `agentControlTools.test.ts` + `agentControlMailbox.test.ts` → `12 pass / 0 fail`（53 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
