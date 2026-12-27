# AgentTool 子代理类型空白归一修复方案

- Issue: [#871](https://github.com/cocosoft/Liri/issues/871) `[bug][agent] getAgentType 未 trim 空白：" explore " 被归一为 custom 并丢内置提示词，与描述符解析口径不一致`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentTypeWhitespaceNormalization.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| `" explore "` 归一为 `custom`，metadata/台账类型错且内置提示词退化为通用默认 | `getAgentType()` 只 `toLowerCase()` 未 `trim()`，与 `resolveAgentDescriptor()` 的 `subagentType.trim()` 口径不一致 |

**成功标准**：`getAgentType()` 先 `trim().toLowerCase()`；`subagent_type:" explore "` 归一为 `explore`，执行 metadata 与台账类型为 `explore`，系统提示词含“探索代理”；未知类型仍为 `custom`。

## 2. 实施原则

- 只补 `trim()` 与既有解析链口径对齐；不改校验/描述符链。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增空白归一用例

`app/tests/tools/AgentTool/agentTypeWhitespaceNormalization.test.ts`：
- fake engine 捕获 `systemPrompt`；`execute({ description, prompt, subagent_type: ' explore ' })`；
- 断言 `status=SUCCESS`、`metadata.agentType === 'explore'`、`getAgentRunLedger().view(agentId)?.type === 'explore'`、engine systemPrompt 含 `探索代理`（当前 metadata custom、prompt 为通用默认，必失败）。

### Task 2（GREEN）：getAgentType 先 trim

- `AgentTool.ts` `getAgentType()`：`const normalizedType = typeName.trim().toLowerCase();`。

### Task 3：验证

- RED → GREEN：新用例 + `agentRouterTypeNormalization` + `agentSwarmRouterPrompt` + `agentRoleLedger`；
- 改动文件 ESLint；
- 提交修复（`Fixes #871`），关闭 issue，回填结果。

## 4. 验收标准

- 空白/大小写包裹的内置类型正确归一类型与提示词；
- 未知类型仍 custom，既有类型用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 改变空字符串行为 | validateInput 已拒绝空白 subagent_type；`getAgentType` 对空/纯空白 trim 后走 falsy 分支返回 defaultType（与 `if (!typeName)` 语义一致） |

## 6. 明确不做

- 不改 `AgentDescriptorResolver`；
- 不改 validateInput 规则；
- 不改 AgentType 联合。

## 7. 实施结果

（待回填）
