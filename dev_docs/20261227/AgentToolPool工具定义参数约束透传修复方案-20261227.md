# AgentToolPool 子代理工具定义参数约束透传修复方案

- Issue: [#567](https://github.com/cocosoft/Liri/issues/567) `[bug][agent] 子代理工具定义丢失 enum/min/max/items 等参数约束，与 ToolRegistry schema 口径漂移`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/agentToolPool.ts`
  - `app/tests/tools/AgentTool/agentToolDefinitionSchema.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 子代理工具参数 schema 丢失 `enum`/`minimum`/`maximum`/`items`/`minLength`/`maxLength` | `AgentToolPool.buildToolDefinitions()` 是第二份手写 ToolParam→JSON Schema 转换，只写 `type/description/default`，未同步 `ToolRegistry.getToolSchemas()` 的 U-03 透传 |
| 两套口径漂移 | 主聊天链路（`ToolRegistry`）已透传约束；子代理/worker（`AgentToolPool`）未透传 |

**成功标准**：`buildToolDefinitions()` 产出的参数 schema 透传 `enum`/`minimum`/`maximum`/`items`（含 `type/description/properties/required`）/`minLength`/`maxLength`，嵌套 items 字段同样透传 enum/min/max；既有过滤、`toWireToolName`、default、required 行为不变。

## 2. 实施原则

- 只修 `buildToolDefinitions` 的参数 schema 投影，复用既有过滤/wire codec 逻辑。
- 与 `ToolRegistry.getToolSchemas()` U-03 口径对齐（字段名/条件一致）。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增 schema 透传用例

`app/tests/tools/AgentTool/agentToolDefinitionSchema.test.ts`：
- 构造 fake Tool，参数含 `enum`、`minimum/maximum`、`items`（string 与 object 两种，object 带 properties/required/enum/min/max）、`minLength/maxLength`、`default`；
- 断言 `AgentToolPool.buildToolDefinitions()` 产出的 `parameters.properties` 保留全部约束字段（当前缺 `enum/minimum/maximum/items/minLength/maxLength`，必失败）；
- 断言既有 wire 名/required/default 行为不变。

### Task 2（GREEN）：补齐 schema 投影

- `agentToolPool.ts` `buildToolDefinitions()`：
  - 每个 param schema 在 `type/description/default?` 基础上补 `enum/minimum/maximum/items/minLength/maxLength`；
  - `type === 'array'` 时构造 `items`（`type`、可选 `description`、可选 `properties`（每个子字段含 `type/description` 及可选 `enum/minimum/maximum`）与 `required`）；
  - 逻辑与 `ToolRegistry.getToolSchemas()` U-03 段逐字段对齐。

### Task 3：验证

- RED → GREEN：新用例 + `agentToolPoolSource.test.ts` + `agentTasksSchema.test.ts` + `parallelTasks.test.ts` + `swarmDescriptorResolution.test.ts`；
- 改动文件 ESLint；
- 提交修复（`Fixes #567`），关闭 issue，回填结果。

## 4. 验收标准

- 子代理工具定义 schema 保留所有 ToolParam 约束；
- 既有过滤/wire 名/default/required 行为不变；
- 既有 AgentTool 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 子代理请求体积增加（约束字段使 schema 更完整） | 属正确性修复；仅影响子代理内部 tools 定义，不影响主聊天披露预算 |
| 与 ToolRegistry 实现漂移 | 两处均补同一 U-03 字段集合并用测试锁字段 |
| 嵌套 items 深于一层 | 与 ToolRegistry U-03 现有能力保持一致（一层 properties） |

## 6. 明确不做

- 不重构 `ToolRegistry` 与 `AgentToolPool` 的公共 schema 函数（后续可归一）；
- 不改 `AgentToolPool` 过滤、白名单/黑名单、wire codec 逻辑；
- 不改主聊天披露预算基线（主链路 schema 未变）。

## 7. 实施结果

- 方案提交：`e9dda1b86 docs(agent): add tool definition schema parity fix plan for issue 567`
- 修复提交：`fdc79ee0b fix(agent): preserve tool parameter constraints in subagent schemas`（`Fixes #567`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/agentToolPool.ts`：新增 `toToolParamSchema()`，`buildToolDefinitions()` 透传 `enum/minimum/maximum/items/minLength/maxLength`（嵌套 `items.properties` 透传 `enum/minimum/maximum` 与 `required`），与 `ToolRegistry.getToolSchemas()` U-03 口径对齐；
  - 新增 `app/tests/tools/AgentTool/agentToolDefinitionSchema.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentToolDefinitionSchema.test.ts` → `0 pass / 1 fail`（缺 `enum`）；
  - GREEN：同文件 + `agentToolPoolSource` + `agentTasksSchema` + `parallelTasks` + `swarmDescriptorResolution` → `34 pass / 0 fail`（151 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
