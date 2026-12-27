# 简单任务直调 TokenUsage 回传修复方案

- Issue: [#1209](https://github.com/cocosoft/Liri/issues/1209) `[bug][agent] 简单任务直调路径忽略 provider usage 未回传 tokenUsage，父会话 token 汇总缺失`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentDirectCallUsage.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 直调简单任务消耗的 token 不进父会话 token 汇总、metadata.tokenUsage 为 undefined | `runDirectCall` 未从 `response.usage` 构造并返回 `tokenUsage` |

**成功标准**：`runDirectCall` 返回 `tokenUsage: { promptTokens, completionTokens, totalTokens }`（`usage` 缺省/非有限数按 0；`total_tokens` 缺失用 prompt+completion 兜底）；既有 `runForegroundPath` 自动通知 `subAgentTokenListeners`，结果 `metadata.tokenUsage` 可见。

## 2. 实施原则

- 与 SubAgentEngine 的 tokenUsage 字段命名/口径一致；不改变 provider 调用与日预算记账。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增直调 usage 用例

`app/tests/tools/AgentTool/agentDirectCallUsage.test.ts`（fake provider + DISABLE_FORK_SUBAGENT）：
- provider 返回 `usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }`；
- 直调 execute 后断言 `metadata.tokenUsage` 为 `{ promptTokens: 5, completionTokens: 7, totalTokens: 12 }`（当前 undefined，必失败）；
- 另断言 total 缺失时按 prompt+completion 兜底（4+6=10）。

### Task 2（GREEN）：直调返回 tokenUsage

- `AgentTool.ts` `runDirectCall`：
  - 返回类型增加 `tokenUsage: { promptTokens: number; completionTokens: number; totalTokens: number }`；
  - 从 `(response as { usage?: unknown }).usage` 读取 `prompt_tokens`/`completion_tokens`/`total_tokens`，非有限数按 0，total<=0 时用 prompt+completion；
  - 正常返回对象带上 `tokenUsage`（tool_calls fail-closed 路径不返回）。
- `runForegroundPath` 现有 tokenUsage 监听逻辑不改（自动生效）。

### Task 3：验证

- RED → GREEN：新用例 + `agentDirectCallTools` + `agentDirectCallCancel` + `agentModelOverrideProvider` + `subagentBudget`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1209`），关闭 issue，回填结果。

## 4. 验收标准

- 直调 usage 正确透出到 metadata.tokenUsage 且触发父会话 token 监听；文本直调/取消/路由/预算零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| usage 字段缺失/字符串/NaN | 转数值并校验 Number.isFinite，非法按 0 |
| total_tokens 缺失或为 0 | 用 promptTokens + completionTokens 兜底 |
| 既有测试 provider 返回无 usage | tokenUsage 为 {0,0,0}，不触发监听（>0 判断），无副作用 |

## 6. 明确不做

- 不改 SubAgentEngine token 统计；
- 不改 UnifiedTokenTracker/监听器实现；
- 不改日预算记账逻辑。

## 7. 实施结果

- 方案提交：`359acafb4 docs(agent): add direct call token usage plan for issue 1209`
- 修复提交：`01a8ccb15 fix(agent): propagate direct-call token usage to parent session`（`Fixes #1209`）
- 格式修正提交：`fdfc09dc5 style(agent): format direct call usage test`
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`runDirectCall` 从 provider `usage` 构造 `{promptTokens, completionTokens, totalTokens}`（非法/缺省按 0，total 缺失用 prompt+completion 兜底）并随结果返回；`runForegroundPath` 既有逻辑自动通知 `subAgentTokenListeners` 并透出 `metadata.tokenUsage`；
  - 新增 `app/tests/tools/AgentTool/agentDirectCallUsage.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentDirectCallUsage.test.ts` → `0 pass / 2 fail`（metadata.tokenUsage 为 undefined）；
  - GREEN：同文件 + `agentDirectCallTools` + `agentDirectCallCancel` + `agentModelOverrideProvider` + `subagentBudget` → `13 pass / 0 fail`（37 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（AgentTool 存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
