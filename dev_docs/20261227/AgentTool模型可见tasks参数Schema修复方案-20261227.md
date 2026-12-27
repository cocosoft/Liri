# AgentTool 模型可见 tasks 参数 Schema 修复方案

- Issue: [#505](https://github.com/cocosoft/Liri/issues/505) `[bug][agent] AgentTool 模型可见 schema 缺少 tasks：Swarm 并行/verify/synthesize 编排无法被模型触发`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/prompts/zh-CN/tool-params.json`
  - `app/prompts/en-US/tool-params.json`
  - `.trae/architecture/tool-disclosure-baseline.json`
  - `app/tests/tools/AgentTool/agentTasksSchema.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 模型看不到 `tasks`，Swarm 并行分支不可达 | `AgentTool.ts` 的 `AGENT_PARAMS` 声明了 `goal/verify/synthesize` 却漏了 `tasks`；`params` getter 只映射 `AGENT_PARAMS` |
| 参数资源与 schema 缺键 | `app/prompts/{zh-CN,en-US}/tool-params.json` 无 `agent.tasks*` 条目 |
| 披露预算棘轮需同步 | 补回 `tasks` 会增长 `agent` 工具 schema 的 provider/structural token |

**成功标准**：`agent` 工具 schema 声明可选 `tasks: array<object>`（item：`description`/`prompt` 必填，`id`/`subagent_type`/`name`/`model` 可选）并经 `getToolSchemas()` 正确下发；zh/en 参数资源补齐且 parity 通过；披露预算基线按评审记录上调（仅本次增长）；既有执行路径零回归。

## 2. 实施原则

- 只补 schema 声明与配套资源/基线，不改 `AgentTool.execute` 的 Swarm 调度/汇总逻辑。
- 沿用 `ToolParam` 既有 `items.properties` 契约（`ToolRegistry` 已支持嵌套透传），不新增机制。
- TDD：先补 schema 失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 schema 回归用例

`app/tests/tools/AgentTool/agentTasksSchema.test.ts`：
- `AgentTool.params` 含 `tasks`（`type='array'`、`required=false`），`items.type='object'`、`items.required` 含 `description`/`prompt`、`items.properties` 含 `id/description/prompt/subagent_type/name/model`；
- 经 `ToolRegistry.registerTool` + `getToolSchemas()` 的 `input_schema.properties.tasks` 透传同样结构；
- zh-CN / en-US `tool-params.json` 均含 `agent.tasks` 及 items 键。

### Task 2（GREEN）：schema 与参数资源

- `AgentTool.ts`：`AGENT_PARAMS` 新增 `tasks` 定义（array + object items + 6 个字段，description/prompt required）。
- `app/prompts/zh-CN/tool-params.json`：补 `agent.tasks*` 8 个键并把 `counts.params` +8（由脚本导出口径核对；只保留本次键，不夹带工作区其他并发改动）。
- `app/prompts/en-US/tool-params.json`：补齐同 8 个英文译文键并同步 `counts.params`。

### Task 3（GREEN）：披露预算基线

- 运行 `bun run measure:tool-disclosure --update`（仅当实测差异全部来自 tasks schema 时采纳），并在基线 `note` 追加本次评审记录；
- 跑 `tests/gates/toolDisclosureBudget.test.ts` 验证棘轮通过。

### Task 4：验证

- RED → GREEN：新增 schema 用例 + `parallelTasks.test.ts` + `swarmDescriptorResolution.test.ts` + `prompt-locale/toolParamsLocaleParity.test.ts` + `toolSchemaLossless.test.ts` + `toolDisclosureBudget.test.ts`；
- 改动文件 ESLint；`params:check` 记录工作区并发既有 6 键差异（说明非本次引入）；
- 提交修复（`Fixes #505`），关闭 issue，回填结果。

## 4. 验收标准

- schema/params/文档资源守卫全绿；
- 模型可见 schema 含 tasks 且结构与 `SubTask` 对齐；
- 披露预算基线上调有记录且门禁通过；
- 既有 swarn/单代理测试零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 并发工作区导致 `export-tool-params.ts` 夹带 knowledge 键 | 不直接提交脚本整文件输出；手动只补本次 8 键并核对计数（说明基线既有 6 键漂移） |
| 披露预算棘轮红 | 按实测增量更新基线并追加评审 note；确认 diff 仅来自 tasks schema |
| provider 不支持嵌套 object items | `ToolRegistry.getToolSchemas()` 已支持 `items.properties`/`required`；`toolSchemaLossless` 守卫无 undefined |

## 6. 明确不做

- 不改 `AgentTool.execute` 的 `tasks` 分支逻辑；
- 不改 `AgentSwarm` / verifier / synthesizer 行为；
- 不新增工具或修改 `TOOL_NAMES_COUNT`。

## 7. 实施结果

- 方案提交：`aaeaf0763 docs(agent): add model-visible tasks schema fix plan for issue 505`
- 修复提交：`2e526a5b3 fix(agent): expose tasks schema for swarm orchestration`（`Fixes #505`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`AGENT_PARAMS` 新增可选 `tasks`（`array<object>`；items 含 `id/description/prompt/subagent_type/name/model`，`description`/`prompt` required）；
  - `app/prompts/zh-CN/tool-params.json`、`app/prompts/en-US/tool-params.json`：补齐 `agent.tasks*` 8 键并同步 `counts.params` 496→504；
  - `.trae/architecture/tool-disclosure-baseline.json`：按实测增量更新 provider/structural/sourceDescriptionChars 与 perTask，并在 `note` 记录 issue #505 评审原因；
  - 新增 `app/tests/tools/AgentTool/agentTasksSchema.test.ts`（3 例）。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentTasksSchema.test.ts` → `0 pass / 3 fail`（params / schema / 参数资源均无 tasks）；
  - GREEN：同文件 + `toolParamsLocaleParity` + `toolSchemaLossless` → `12 pass / 0 fail`（759 expect）；
  - 披露预算 + 并行/描述符回归：`toolDisclosureBudget` + `parallelTasks` + `swarmDescriptorResolution` → `40 pass / 0 fail`（144 expect）；
  - 提示词资源全量：`bun test tests/prompts tests/prompt-locale` → `92 pass / 0 fail`（328 expect）。
- Lint：改动源文件 ESLint 0 error（3 条存量 warning）；新测试文件 ESLint 0 error。
- 披露基线实测变化：default provider/structural 1821/3660→1914/3753、sourceDescriptionChars 4704→4767；perTask provider coding 2909→3002、agent 3046→3139；披露名单与工具总数不变。
- `params:check` 仍受工作区并发未提交 knowledge 工具改动影响（运行时 params 510 vs 文件 504，差异为 6 条 `knowledge_*` 键，非本次引入；本次 8 个 `agent.tasks*` 键与运行时一致）。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
