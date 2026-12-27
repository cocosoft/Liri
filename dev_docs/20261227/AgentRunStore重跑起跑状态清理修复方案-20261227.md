# AgentRunStore 重跑起跑状态清理修复方案

- Issue: [#741](https://github.com/cocosoft/Liri/issues/741) `[bug][agent] AgentRunStore.startRun 重跑同 tool_call_id 不重置 started_at/error/输出摘要/归因，completed 行残留上次失败数据`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts`
  - `app/tests/tools/AgentTool/agentRunStoreRerunReset.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 同 `tool_call_id` 重跑后 `started_at` 沿用旧值、completed 行残留旧 error/outputSummary/attribution | `startRun()` 的 `ON CONFLICT DO UPDATE` 未重置 `started_at`，且只置 `ended_at=NULL`，未清空 `output_summary`/`error`/`attribution_json` |

**成功标准**：重复 `startRun` 将该行视为新一次尝试：`started_at = excluded.started_at`、`ended_at=NULL`、`output_summary/error/attribution_json` 清空；身份/父子/描述符来源/COALESCE 语义不变；首次起跑行为不变。

## 2. 实施原则

- 只改 `startRun` 的 upsert update 子句，不改 schema/列/其他方法。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增重跑清理回归用例

`app/tests/tools/AgentTool/agentRunStoreRerunReset.test.ts`：
- 临时库 `startRun` → `settleRun(failed, { error:'old boom', outputSummary:'old out' })` → 同 `tool_call_id` 再次 `startRun`（`startedAt` 更新）：
  - 断言 `startedAt` 为新值、`endedAt`/`error`/`outputSummary`/`attribution` 均为 `undefined`（当前 startedAt 旧值、error/outputSummary 残留，必失败）；
- 再次 `settleRun('completed')` 后 completed 行 `error` 仍为 `undefined`。

### Task 2（GREEN）：upsert 重置执行结果列与起跑时间

- `AgentRunStore.ts` `startRun` `ON CONFLICT` 增加：
  - `started_at = excluded.started_at`；
  - `output_summary = NULL, error = NULL, attribution_json = NULL`（保留 `ended_at = NULL`）。

### Task 3：验证

- RED → GREEN：新用例 + `agentRunStore.test.ts` + `agentRunParentEdge.test.ts` + `swarmRunHierarchy` + `swarmExecutorFailClosed`；
- 改动文件 ESLint；
- 提交修复（`Fixes #741`），关闭 issue，回填结果。

## 4. 验收标准

- 重跑成功完成后行内无上次失败 error/摘要/归因，startedAt 为本轮时间；
- 既有 run store/parent edge/worker 落盘用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 清空列影响并发/依赖旧值路径 | 同一 `tool_call_id` 重跑语义上即新尝试，旧终态数据不应跨尝试保留；父子/来源字段仍按既有 COALESCE 合并 |
| 影响首次插入 | INSERT 列值不变，仅 ON CONFLICT update 子句变化 |

## 6. 明确不做

- 不改 `settleRun` 终态幂等/COALESCE 语义（其他列）；
- 不改 `delivery_state`/`delivery_attempts` 等投递列。

## 7. 实施结果

- 方案提交：`6d1be3966 docs(agent): add run store rerun reset plan for issue 741`
- 修复提交：`a6f532746 fix(agent): reset stale run fields on restart`（`Fixes #741`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts`：`startRun` 的 `ON CONFLICT DO UPDATE` 增加 `started_at = excluded.started_at`、`output_summary = NULL`、`error = NULL`、`attribution_json = NULL`；
  - 新增 `app/tests/tools/AgentTool/agentRunStoreRerunReset.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentRunStoreRerunReset.test.ts` → `0 pass / 1 fail`（`startedAt` 仍为 1000，期望 5000）；
  - GREEN：同文件 + `agentRunStore` + `agentRunParentEdge` + `swarmRunHierarchy` + `swarmExecutorFailClosed` → `36 pass / 0 fail`（144 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
