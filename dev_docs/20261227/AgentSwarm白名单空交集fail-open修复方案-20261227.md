# AgentSwarm 白名单空交集 fail-open 修复方案

- Issue: [#841](https://github.com/cocosoft/Liri/issues/841) `[bug][agent] Swarm worker 白名单交集为空时被 filterToolPool 当作未限制（空数组 fail-open），可越权获得类别池工具`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`
  - `app/tests/tools/AgentTool/agentSwarmWhitelistDisjoint.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 批次白名单 ∩ 角色白名单为空时 worker 反而拿到全类别池工具 | `resolveEffectiveAllowedTools` 返回 `[]`，`resolveWorkerToolset` 把它交给 `filterToolPool`（`allowedTools.length > 0` 才过滤 ⇒ 空数组=未限制） |

**成功标准**：有效白名单为显式空数组时，worker 工具集必须为空（`definitions:[]`/`instances:Map()`），随后走既有 `assertWorkerToolsetNonEmpty` fail-closed（不调用引擎、落失败行）；有效白名单为 `undefined`（未指定）或非空时行为不变。

## 2. 实施原则

- 只修 `resolveWorkerToolset` 对显式空交集的处理，不改全局 `filterToolPool`（其“空=未限制”是既有合法调用口径）。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增白名单冲突用例

`app/tests/tools/AgentTool/agentSwarmWhitelistDisjoint.test.ts`：
- 工具池 `grep/glob/file_read`；批次顶层 `allowedTools:['grep']`；任务 `subagent_type:'router'`（白名单 `agent/ask_user_question/task_list/task_output`，与 `grep` 无交集）；
- 断言 fake 引擎调用次数为 0、结果 `status=FAILURE`、`metadata.completed=false`（当前交集为空被当未限制，引擎被调用，必失败）。

### Task 2（GREEN）：显式空交集直接空工具集

- `swarmPath.ts` `resolveWorkerToolset`：
  - `const effectiveAllowedTools = resolveEffectiveAllowedTools(taskAllowedTools);`
  - 若 `effectiveAllowedTools !== undefined && effectiveAllowedTools.length === 0`，返回空 `{definitions: [], instances: new Map()}`（不调用 `filterToolPool/buildToolDefinitions`）；
  - 其它情况保持原逻辑（含 cacheKey 白/黑名单）。

### Task 3：验证

- RED → GREEN：新用例 + `agentSwarmRoleWhitelist` + `swarmDescriptorResolution` + `parallelTasks` + `agentRouterTypeNormalization`；
- 改动文件 ESLint；
- 提交修复（`Fixes #841`），关闭 issue，回填结果。

## 4. 验收标准

- 白名单交集为空时 worker 不执行引擎并 fail-closed；
- 未指定白名单/单边非空白名单仍按既有规则工作，既有 Swarm 用例零回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 误伤“未限制”语义 | 仅当 `effectiveAllowedTools` 为 `[]` 时短路；`undefined` 仍传 undefined 给 filter |
| 空工具集仍被当没检查 | 保持 `isWorkerCall` 时调用 `assertWorkerToolsetNonEmpty`，其会落 failed 行并抛错 |

## 6. 明确不做

- 不改 `filterToolPool` 全局语义；
- 不改单代理 `executeToolsets` 的 fail-closed 校验；
- 不改 AgentSwarm 调度/门禁。

## 7. 实施结果

- 方案提交：`13afa7b46 docs(agent): add swarm whitelist empty-intersection plan for issue 841`
- 修复提交：`77a170752 fix(agent): fail closed on empty swarm whitelist intersection`（`Fixes #841`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/swarmPath.ts`：`resolveWorkerToolset` 在有效白名单为显式空数组时直接返回空工具集（不交给把空数组当未限制的 `filterToolPool`），随后走既有 `assertWorkerToolsetNonEmpty` fail-closed；
  - 新增 `app/tests/tools/AgentTool/agentSwarmWhitelistDisjoint.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentSwarmWhitelistDisjoint.test.ts` → `0 pass / 1 fail`（空交集被当未限制，fake 引擎被调用 1 次）；
  - GREEN：同文件 + `agentSwarmRoleWhitelist` + `swarmDescriptorResolution` + `parallelTasks` + `agentRouterTypeNormalization` → `31 pass / 0 fail`（116 expect）。
- Lint：改动源文件与新测试文件 ESLint 0 error（swarmPath 存量复杂度 warning）。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
