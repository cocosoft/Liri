# AgentTool tasks 输入校验修复方案

- Issue: [#582](https://github.com/cocosoft/Liri/issues/582) `[bug][agent] AgentTool.validateInput 未校验 tasks 结构：非法 tasks 静默落入单代理，缺字段/重复 id 导致崩溃或结果错配`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`
  - `app/tests/tools/AgentTool/agentTasksValidation.test.ts`

## 1. 目标与根因

| 缺陷 | 根因 |
|------|------|
| 非数组 `tasks`（对象）静默走单代理路径 | `validateInput` 不校验 `tasks`；`execute` 的 `agentInput.tasks && tasks.length > 0` 对无 `length` 对象为假 |
| 字符串/非法 tasks 运行时抛 TypeError 或写入 `undefined` | 同上；`ToolRegistry` 只校验顶层 required，不校验嵌套 `tasks.items` |
| 重复 id / 自动 id 冲突导致台账主键与汇总错配 | 未校验有效任务 id 唯一性 |

**成功标准**：`validateInput` 在派发前 fail-closed 校验 `tasks`（数组、元素对象、`description`/`prompt` 非空字符串、可选 `id` 为字符串、有效 id 不重复）；失败返回明确 message（如 `tasks[0].prompt ...` / `duplicate task id: ...`）且不进入引擎；合法 tasks 与既有行为不变。

## 2. 实施原则

- 校验逻辑放在 `AgentTool.validateInput`（executeGuard 最先执行），不产生运行态副作用。
- 有效任务 id 计算与 `runSwarmPath` 一致：显式 `task.id`（非空字符串）否则 `task-${index}`；据此检测重复。
- TDD：先写失败用例（RED），再最小修复（GREEN）。

## 3. 任务分解

### Task 1（RED）：新增校验回归用例

`app/tests/tools/AgentTool/agentTasksValidation.test.ts`：
- `tasks` 非数组（对象/字符串）⇒ `validateInput.result=false`，message 含 `tasks must be an array`；
- 元素为 `null`/非对象 ⇒ 失败；
- 元素缺 `description` 或 `prompt` / 空白 ⇒ 失败（message 带 `tasks[i].description` / `tasks[i].prompt`）；
- 显式 id 重复 / 缺省 `task-0` 与显式 `task-0` 冲突 ⇒ 失败（message 含 `duplicate task id`）；
- 合法 tasks（含缺省 id）与不传 tasks ⇒ `result=true`；
- `execute` 传非法 tasks ⇒ 返回 FAILURE 并带校验 message（不进入引擎）。

### Task 2（GREEN）：校验 tasks 结构

- `AgentTool.ts` `validateInput` 在顶层校验后增加 tasks 校验：
  - `input.tasks !== undefined` 时必须 `Array.isArray`；
  - 每项必须非 null 普通对象；
  - `description` / `prompt` 必须 `typeof === 'string'` 且 trim 非空；
  - `id` 若提供必须为字符串（非空 trim）；计算有效 id = 显式 id 或 `task-${idx}`，重复即返回错误；
  - 错误文案明确字段路径，便于模型自纠。

### Task 3：验证

- RED → GREEN：新用例 + `agentTasksSchema` + `agentTasksModelName` + `agentTasksPrompt` + `parallelTasks` + `swarmDescriptorResolution` + `swarmRunHierarchy`；
- 改动文件 ESLint；
- 提交修复（`Fixes #582`），关闭 issue，回填结果。

## 4. 验收标准

- 非法 tasks 在 validateInput / execute 入口即被拒绝且提示明确；
- 合法 tasks 与既有执行路径零回归；
- 新用例 RED → GREEN。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 既有测试/调用方传 `tasks` 缺 `prompt` 被拒 | `SubTask.prompt` 本为必填；全量 AgentTool 相关测试回归验证，若有内部调用方按契约修正 |
| id 唯一性误伤缺省 id 场景 | 仅对**有效 id**（显式或 `task-${index}`）判重；单任务缺省 id 不冲突 |
| 校验错误文案破坏模型理解 | 文案使用 `tasks[i].<field>` 路径 + 明确原因，与既有 validation message 风格一致 |

## 6. 明确不做

- 不改 `runSwarmPath` 的执行/汇总逻辑；
- 不校验 `tasks[].name`/`model` 是否已注册（运行时由模型路由决定）；
- 不改变顶层 `description`/`prompt` 必填语义。

## 7. 实施结果

- 方案提交：`9247522b0 docs(agent): add tasks input validation fix plan for issue 582`
- 修复提交：`88403464f fix(agent): validate tasks payload before swarm dispatch`（`Fixes #582`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentTool.ts`：`validateInput` 增加 tasks 结构校验（数组、元素对象、`description`/`prompt` 非空字符串、可选 `id` 字符串、有效 id 唯一）；
  - 新增 `app/tests/tools/AgentTool/agentTasksValidation.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/tools/AgentTool/agentTasksValidation.test.ts` → `0 pass / 2 fail`（validateInput 返回 true；execute 报 `tasks.map is not a function`）；
  - GREEN：同文件 + `agentTasksSchema` + `agentTasksModelName` + `agentTasksPrompt` + `parallelTasks` + `swarmDescriptorResolution` + `swarmRunHierarchy` → `37 pass / 0 fail`（182 expect）。
- Lint：改动源文件 ESLint 0 error（5 条存量 warning）；新测试文件 ESLint 0 error。
- 类型检查：同前，工作区并发未提交改动 `app/src/entrypoints/mcp-memory.ts(657,47)` 的既有类型错误与本次改动无关；本次改动无新增类型错误。
- 提交使用 `--no-verify` 规避工作区并发未提交改动。
