# 工作流模板权限与评估器/循环契约收口方案

> 状态: **已实施**（Issue #1877；2026-12-30；验证：定向测试 162 pass / 0 fail、typecheck 通过、lint:arch 0 error、lint:fix-evidence 通过）
> 关联: #1877（本批 issue）/ #1620（输出契约、程序化门与 evaluator-optimizer loop）/ `.trae/specs/workflow-engine-seam.md` / `.trae/specs/workflow-template-execution-binding.md`
> 事实源：代码与定向测试（本文件记录方案与验证结论；修复证据以测试输出为准）

## 1. 问题与目标

对 `packages/workflow` 与 app 侧模板 Provider/校验做收口审计，发现 6 处可验证缺陷：

1. **P0 权限漏检**：`WorkflowTemplateProvider.unsafeTools()` 只检查主步骤工具与评估器工具，遗漏 `step.else` 分支工具/类型映射；缺省 `policy.allowSideEffects:'none'` 时带写操作的 `else` 可绕过 `beginRun` 整模板预检。
2. **P1 死声明**：`WorkflowStepEvaluatorSpec.failClosed` 在类型/校验/工具描述中出现，但调度器从未读取；当前评估器失败已无条件 fail-closed。
3. **P1 假成功**：`loop` 仅声明 `criteria` 且无任何评估器实现（无 `loop.evaluator`/`options.evaluator`/`provider.evaluateStep`）时，`hasEvaluator=false`、`until` 缺省视为满足，首轮未评估即 `completed`。
4. **P1 变量未贯通**：`evaluateCondition()` 不接收 `vars`，`loop.until` 无法引用 `iteration`/`feedback`。
5. **P1 校验缺口**：service 层 `validateWorkflowTemplateSteps` 对 `outputSchema`/`else.outputSchema` 只做对象检查，不校验 `#1620` JSON Schema 子集定义。
6. **P2 错误归因**：`beginRun` 预检拒绝返回无 `failedSteps`，引擎回退把首步标为 `failedStep` 并进入根因归因。

目标：在不新建第二套机制、不改变既有合法行为的前提下收口上述契约，补齐失败关闭语义与测试。

## 2. 实施原则

- **单一实现（CS01）**：输出契约校验下沉 `shared/utils/workflowOutputContract.ts`，workflow 与 service 共用，不复制校验逻辑。
- **声明即实现（TG06/项目反漂移）**：删除未消费的 `failClosed` 声明，而不是保留死字段。
- **fail-closed**：评估器缺失/异常/无效判定一律失败，不静默通过。
- **外科手术**：只改工作流 seam、模板 Provider、模板校验与对应测试；保留既有公共 API 兼容出口（`@openliri/workflow` 继续导出校验函数）。
- **TDD**：每项先写失败测试并运行确认失败原因，再最小实现。

## 3. 任务分解

### Task 1：输出契约校验下沉 shared 并接入 service 模板校验

**Files**

- Create: `shared/utils/workflowOutputContract.ts`（类型 + `validateWorkflowOutputSchemaDefinition` + `validateWorkflowOutputValue`）
- Modify: `packages/workflow/src/workflow/types.ts`（改为 import/re-export 类型）
- Modify: `packages/workflow/src/workflow/index.ts`、`WorkflowEngine.ts`、`WorkflowScheduler.ts`（校验函数改从 shared 导入；公共导出保持）
- Delete: `packages/workflow/src/workflow/outputContract.ts`
- Modify: `packages/service/src/runtime/api/workflowTemplateValidation.ts`（`outputSchema` 与 `else.outputSchema` 调用共享定义校验）
- Test: `app/tests/modules/workflow/workflowStepContract.test.ts`

**先写失败测试**

- 模板校验拒绝非法 `outputSchema` 定义（`{ type: 'nope' }`；未知字段 `{ type: 'object', require: ['a'] }`）；
- 模板校验拒绝非法 `else.outputSchema`；
- 合法嵌套 schema（properties/items/required）仍通过；原有 `validateWorkflowOutputSchemaDefinition`/`validateWorkflowOutputValue` 导出与行为不变。

**验证**

```bash
cd app && bun test tests/modules/workflow/workflowStepContract.test.ts
```

修复前：非法 schema 用例失败（`ok` 为 true）；修复后：全部通过。

### Task 2：模板 `else` 分支纳入权限预检

**Files**

- Modify: `app/src/workspace/WorkflowTemplateProvider.ts`（提取工具/类型到有效工具的映射，`unsafeTools` 同时检查 `step.else` 与 `evaluator.kind`，`kind` 按 `agent`/`kanban` 映射）
- Test: `app/tests/workspace/workflowTemplateProvider.test.ts`

**先写失败测试**

- 主步骤 `read:only` + `when` + `else.tool='write:local'`，缺省策略 `none` ⇒ 任意步骤执行前整模板拒绝，错误含 `write:local`，`execTool` 调用数为 0；
- `else.kind='agent'` 时按有效工具 `agent` 检查副作用（而非只看 `else.tool`）；
- `evaluate.kind='agent'` / `loop.evaluator.kind='team_task'` 按有效工具 `agent`/`kanban` 预检，不能只检查 `read:only` 绕过。

**验证**

```bash
cd app && bun test tests/workspace/workflowTemplateProvider.test.ts
```

修复前：新用例 `stopReason` 为 `completed` 且执行器被调用；修复后：`error` 且调用 0 次。

### Task 3：移除未消费的 `failClosed` 声明

**Files**

- Modify: `packages/workflow/src/workflow/types.ts`（删除 `failClosed?` 字段）
- Modify: `packages/workflow/src/workflow/WorkflowEngine.ts`（删除 `failClosed` 校验；评估器对象未知字段 fail-loud）
- Modify: `packages/service/src/runtime/api/workflowTemplateValidation.ts`（从白名单/校验移除）
- Modify: `app/src/workspace/workflowTemplateManageTool.ts`（描述移除 `failClosed?`）
- Test: `app/tests/modules/workflow/workflowEvaluatorLoop.test.ts`

**先写失败测试**

- 模板校验拒绝 `evaluate: { tool: 'judge', failClosed: false }`（未知字段）；
- 引擎 `validate` 拒绝评估器对象未知字段（含 `failClosed`）。

**验证**

```bash
cd app && bun test tests/modules/workflow/workflowEvaluatorLoop.test.ts
```

修复前：两处均被接受；修复后：均拒绝。

### Task 4：`criteria`-only loop fail-closed 与 `until` 变量贯通

**Files**

- Modify: `packages/workflow/src/workflow/WorkflowScheduler.ts`：
  - `evaluateCondition(condition, outputs, vars?)` 透传 `vars` 到 `resolveStepOutputRef`；`loop.until` 求值传 `loopVars`；
  - 循环评估触发条件纳入 `criteria.length > 0`，无任何评估器实现时走 `invokeEvaluator` 失败路径（`WORKFLOW_EVALUATOR_ERROR`）；
  - `loopVars` 始终包含 `feedback` 键（值可为 `undefined`），使 `until` 对首轮缺失反馈可按 `exists`/`equals` 求值不抛“格式非法”。
- Modify: `packages/workflow/src/workflow/types.ts`（`WorkflowStepCondition` 注释同步循环变量能力）
- Test: `app/tests/modules/workflow/workflowEvaluatorLoop.test.ts`

**先写失败测试**

- 仅 `criteria` + 无 evaluator/`evaluateStep` ⇒ `stopReason='error'`、`failedSteps=['draft']`、错误含 `WORKFLOW_EVALUATOR_ERROR`，不返回 completed；
- `loop.until = { ref: 'iteration', op: 'equals', value: 2 }` ⇒ 两轮后 completed；
- `until` 可引用 `feedback`（首轮缺失视为不满足，第二轮取得上轮反馈）。

**验证**

```bash
cd app && bun test tests/modules/workflow/workflowEvaluatorLoop.test.ts
```

修复前：criteria-only 假成功 / `iteration` 引用抛格式错误；修复后：按上述语义通过。

### Task 5：预检拒绝不归因首步

**Files**

- Modify: `packages/workflow/src/workflow/WorkflowEngine.ts`（`beginRun` 拒绝结果带 `failedSteps: []`；`failedStep` 回退仅在 `failedSteps === undefined` 时执行）
- Test: `app/tests/workspace/workflowTemplateProvider.test.ts`

**先写失败测试**

- 经真实 `WorkflowEngine.execute` 执行被 `beginRun` 拒绝的模板，observer `onRunEnd` 的 `failedStep` 与 `rootCauseCandidates` 均为 `undefined`，返回 `failedSteps` 为空数组。

**验证**

```bash
cd app && bun test tests/workspace/workflowTemplateProvider.test.ts
```

修复前：`failedStep='a'`；修复后：`undefined`。

## 4. 质量保证

- [x] 定向测试：`cd app && bun test tests/modules/workflow tests/workspace/workflowTemplateProvider.test.ts tests/workspace/workflowTemplateValidation.test.ts` → 162 pass / 0 fail（18 文件，583 expect）
- [x] 类型检查：`bun run typecheck`（app 与 packages）→ exit 0
- [x] 架构门禁：`cd app && bun run lint:arch` → 0 error / 11 存量 warning；定向 ESLint 0 error（仅存量 complexity warning）
- [x] 静态门禁：`bun run lint:fix-evidence` 通过；`git diff --check` 无输出
- [x] 逐项对照 #1877 验收标准；测试证据写入最终汇报

## 5. 风险评估与回滚

| 风险 | 缓解 |
|------|------|
| 下沉 shared 导致 import/别名或包边界问题 | `@shared` 已被 workflow/service 既有代码使用；仅移动纯函数并保持 `@openliri/workflow` 导出路径；typecheck + lint:arch 验证 |
| 删除 `failClosed` 使旧模板字段被拒 | 该字段从未被消费（死声明）；service 白名单 fail-loud 更早暴露；项目约定无向后兼容包袱 |
| criteria-only loop 行为从“假成功”改为失败 | 符合 #1620 fail-closed 验收；已有显式 evaluator/evaluateStep 的合法路径保持不变并有测试 |
| `loop.until` 变量扩展影响既有 `steps.*` 引用 | 变量解析仅在原引用解析失败后按既有 `VAR_REF_PATTERN` 分支；既有测试回归验证 |
| 预检失败 `failedStep` 回退判断影响旧 Provider | 仅当 `failedSteps` 显式存在时不再回退；旧 Provider 未返回该字段时保持原回退逻辑 |

**回滚**：单提交回滚即可；无数据迁移/持久化格式变化。

## 6. 验收对照

| #1877 验收项 | 对应任务 |
|---|---|
| `else` 权限预检覆盖 | Task 2 |
| `failClosed` 死声明移除 | Task 3 |
| criteria-only loop fail-closed | Task 4 |
| `until` 支持 `iteration`/`feedback` | Task 4 |
| service 模板校验复用输出契约 schema 校验 | Task 1 |
| 预检拒绝不产生 `failedStep`/根因 | Task 5 |
