# 任务分工页角色/阶段不可用模型占位修复方案

- Issue: [#149](https://github.com/cocosoft/Liri/issues/149) `[bug] 任务分工页角色分配/阶段映射缺少不可用模型占位：已禁用/删除模型被静默显示为未设置`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/modelAdmin/TaskAssignment.tsx`
  - `client/src/components/modelAdmin/__tests__/TaskAssignment.test.tsx`（新增）

## 1. 目标与根因

N-47 只为 `taskDefs.map` 的主任务下拉增加了 `renderOrphanModelOption(task.type)`；角色分配（generator/verifier）与 PDCA 阶段映射（plan/do/check/act）的 `select` 没有占位项，当前值指向已禁用/已删除模型时受控 `select` 无匹配 option，浏览器静默显示首项「未设置/默认」，UI 与 DB 不一致。`handleReset` 也未把 `getTasksWithSources()` 返回的 `modelNames` 写回状态。

**成功标准**：三类下拉对「当前值存在但不在可用选项中」都保留真实 value 并显示禁用占位项（真实显示名来自 `modelNames` 或回退原 id）；重置后 `modelNames` 同步刷新；正常模型选项不回归。

## 2. 实施原则

- 复用既有 `model.orphanModelOption` 文案与占位样式，不新增交互。
- 只改前端组件与测试。

## 3. 任务分解

### Task 1（TDD）：组件测试先行

- 新增 `client/src/components/modelAdmin/__tests__/TaskAssignment.test.tsx`：
  - mock `modelService.list` 返回 active + disabled 模型（disabled 被过滤出 options）；`modelSwitchService.getTasksWithSources` 返回
    `tasks: { default:'uuid-active', generator:'uuid-gone', verifier:'uuid-disabled' }`，
    `modelNames: { 'uuid-gone':'Gone Model', 'uuid-disabled':'Disabled Model' }`；
    `getTaskDefinitions` 返回 `[]`；`getPhaseMapping` 返回 `{ plan:'uuid-disabled' }`；
  - 断言角色 `generator` 的 select 仍保留 value `uuid-gone` 且存在 disabled option（文案含真实名 Gone Model）；`verifier` 同理保留 `uuid-disabled`；
  - 断言阶段 `plan` select 保留 value `uuid-disabled` 且存在 disabled option；
  - 断言正常 active 模型选项仍存在；`modelNames` 占位可用。
  - 先运行确认失败（RED）。

### Task 2：实现

- `TaskAssignment.tsx`：
  - 抽出 `renderOrphanOption(current: string | undefined, taskType: string)`；`renderOrphanModelOption(taskType)` 复用前者；
  - 角色下拉默认项后调用 `renderOrphanOption(tasks[role.key], "chat")`；
  - 阶段下拉默认项后调用 `renderOrphanOption(phaseMapping[phase.key], phase.key)`；
  - `handleReset` 同时 `setModelNames(modelNames)`。

### Task 3：验证与交付

- 运行组件测试、client typecheck、改动文件 ESLint；提交修复（`Fixes #149`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 组件测试覆盖角色/阶段两类占位、正常模型选项保留、disabled 模型被过滤仍能显示兜底项。
- 保持主任务占位逻辑不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 占位 option 被用户选择提交 | option `disabled`（与主任务占位一致） |
| 正常模型误判为孤儿 | 复用 `getAvailableModels` 同一过滤口径判断 `inOptions` |
| 重置后名称仍旧 | `handleReset` 同步 `setModelNames` |

## 6. 明确不做

- 不改后端任务定义/接口。
- 不改 `modelSwitchService`。
- 不调整阶段映射的后端语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #149）
- `TaskAssignment.tsx`：抽出 `renderOrphanOption(current, taskType)` 通用占位渲染；主任务下拉复用、角色分配（generator/verifier）与 PDCA 阶段映射（plan/do/check/act）下拉在默认项后渲染不可用模型禁用占位项（显示 `modelNames` 真实名或原 id）；`handleReset` 同步 `setModelNames`。
- 新增 `TaskAssignment.test.tsx`：覆盖角色缺失/禁用占位、阶段禁用占位、正常模型选项不回归、重置刷新 `modelNames`。
- 验证：客户端定向回归 **37 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
