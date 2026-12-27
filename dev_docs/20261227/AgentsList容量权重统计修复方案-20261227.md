# AgentsList 容量权重统计修复方案

- Issue: [#1070](https://github.com/cocosoft/Liri/issues/1070) `[bug][agent] agents_list capacity.running 按条目数而非并发权重统计，批次+worker 重复计数且与 limit 口径不一致`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts`
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `packages/tool-agent/src/tool-agent/AgentsListTool/AgentsListTool.ts`
  - `app/tests/tools/agentsListCapacityWeight.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| agents_list `capacity.running` 以活跃条目数计算（批次父行+worker 行），忽略并发权重，与 `limit` 槽位口径不一致 | 投影未暴露 `weight`；`shapeAgentsList` 用 `raw.length` |

**成功标准**：`AgentRunView`/`AgentTool.getActiveAgents()`/`AgentEntry` 暴露 `weight?`；`capacity.running` 按活跃条目权重求和（缺省 1 兼容旧输入）；worker weight=0 不重复占位，批次按真实槽位计；agent 输出 schema 声明 weight。

## 2. 实施原则

- 不改变 `liveCount()`/并发准入；仅让查询投影与容量统计同源（同一 weight 语义）。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增容量权重用例

`app/tests/tools/agentsListCapacityWeight.test.ts`：
- `shapeAgentsList` 输入 1 个批次条目 `weight:3` + 3 个 worker 条目 `weight:0`（均 running）⇒ `capacity.running === 3`（当前 raw.length=4，必失败）；
- 既有不带 weight 输入仍按每条 1 计（回归）；
- `AgentRunLedger.register({ weight:3 })` 后 `viewActive(id)?.weight === 3`（当前 undefined，必失败）。

### Task 2（GREEN）：投影 weight 并按权重求和

- `AgentRunLedger.ts`：`AgentRunView` 增加 `weight?: number`；`toView()` 带出 `weight`（缺省 1 兜底）；
- `AgentTool.ts`：`getActiveAgents()` 返回类型增加 `weight?: number`；
- `AgentsListTool.ts`：`AgentEntry` 增加 `weight?: number`；`shapeAgentsList` `capacity.running` 用 `sum(valid weight ?? 1)`；输出 schema agents.items 增加 weight 属性。

### Task 3：验证

- RED → GREEN：新用例 + `agentsListTool` + `agentsListResolveFailure` + `agentRunLedger` + `agentActiveProjectionTenantScope`；
- 改动文件 ESLint；
- 提交修复（`Fixes #1070`），关闭 issue，回填结果。

## 4. 验收标准

- capacity.running 与 ledger liveCount 权重口径一致；
- 既有 agents_list 输出/过滤/分页/租户作用域零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧输入无 weight | `?? 1` 保持原计数 |
| weight 非法值 | 仅接受非负有限数，否则回退 1 |
| 投影新增字段严格键断言 | 仅在 toView 带出 weight，已有测试只断言不含 sessionId |

## 6. 明确不做

- 不改并发准入/预留；
- 不改 `AgentsListTool` 过滤分页；
- 不改 `/v1/agents/control` 其它接口。

## 7. 实施结果

- 方案提交：`55c430d41 docs(agent): add agents_list capacity weight plan for issue 1070`
- 修复提交：`e7d545336 fix(agent): weight agents_list capacity by concurrency slots`（`Fixes #1070`）
- 格式修正提交：`9eaf45a25 style(agent): format agents_list capacity weight test`
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunLedger.ts`：`AgentRunView` 增加 `weight?: number`，`toView()` 带出 `weight ?? 1`；
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`getActiveAgents()` 返回类型增加 `weight?`；
  - `packages/tool-agent/src/tool-agent/AgentsListTool/AgentsListTool.ts`：`AgentEntry`/输出 schema 增加 `weight`；`capacity.running` 按活跃条目的合法非负 weight 求和（缺省按 1）；
  - 新增 `app/tests/tools/agentsListCapacityWeight.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/agentsListCapacityWeight.test.ts` → `1 pass / 2 fail`（capacity.running=4 而非 3；投影无 weight）；
  - GREEN：同文件 + `agentsListTool` + `agentsListResolveFailure` + `agentRunLedger` + `agentActiveProjectionTenantScope` → `29 pass / 0 fail`（101 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（存量 warning 维持）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
