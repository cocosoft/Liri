# 阶段映射保存校验补齐方案

- Issue: [#320](https://github.com/cocosoft/Liri/issues/320) `[bug] 阶段映射保存缺少形状与模型可用性校验：可存坏值/不可用模型，非字符串导致 500`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/tests/ai/phaseMappingValidation.test.ts`（新增）

## 1. 目标与根因

`handleSavePhaseMapping` 直接 `setPhaseMapping(body)`，缺少任务分工已有的形状校验与目标可用性校验 ⇒ 非字符串落库导致 SQLite 500、不可用模型（删除/禁用/供应商未激活）可被保存并在运行时命中。

**成功标准**：`PUT /v1/models/phase-mapping` 先做扁平映射形状校验（非法值 400 + invalidKeys），再对**本次改动**的阶段键做目标可用性校验（不可用 400 + details），通过后才 `setPhaseMapping`；未改动的历史坏条目不阻断（与任务分工 P2-6 口径一致）。

## 2. 实施原则

- 复用既有纯函数 `findInvalidTaskAssignmentValues` / `pickChangedTaskAssignments` / `validateTaskRoutingTargets`，不重复实现判据。
- 抽出纯异步函数 `validatePhaseMappingSave(body, current, deps?)` 供 handler 与单测共用；无形状错误时不调用可用性校验。
- TDD：真实行为测试 + 源码接线测试先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/phaseMappingValidation.test.ts`：
  - 导入 `validatePhaseMappingSave` 与 `TaskRoutingValidationDeps`；
  - fake deps：`m-good` enabled provider p1(active)、`m-disabled` enabled=false、`m-inactive` provider p2(inactive)、`m-missing` 不存在、`getPricing` 返回 undefined（只走 byId）；
  - 用例：
    1. `{plan: {nested:true}}` ⇒ `shapeErrors=['plan']`、`routingProblems=[]`（且不校验目标）；
    2. `{plan:'m-missing'}` / `{do:'m-disabled'}` / `{check:'m-inactive'}` ⇒ `routingProblems` 非空且文案包含对应原因；
    3. `{plan:'m-good'}` ⇒ 两者均空；
    4. 历史坏值未改动：current `{plan:'m-missing'}`、body `{plan:'m-missing', do:'m-good'}` ⇒ 仅校验改动的 `do`，`routingProblems=[]`；
  - 源码接线断言：`handleSavePhaseMapping` 中依次出现 `validatePhaseMappingSave(`、`if (shapeErrors.length > 0)`、`if (routingProblems.length > 0)`、`setPhaseMapping`，且 `setPhaseMapping` 位于两个校验之后。
- 先运行确认失败（导出缺失，RED）。

### Task 2：实现

- `ModelRuntimeAPI.ts`：
  ```ts
  export async function validatePhaseMappingSave(
    body: Record<string, unknown>,
    current: object,
    deps?: TaskRoutingValidationDeps
  ): Promise<{ shapeErrors: string[]; routingProblems: string[] }> {
    const shapeErrors = findInvalidTaskAssignmentValues(body);
    if (shapeErrors.length > 0) {
      return { shapeErrors, routingProblems: [] };
    }
    const changed = pickChangedTaskAssignments(body, current);
    const routingProblems = await validateTaskRoutingTargets(changed, deps);
    return { shapeErrors: [], routingProblems };
  }
  ```
- `handleSavePhaseMapping`：
  - body 改为 `Record<string, unknown>`；
  - `const { shapeErrors, routingProblems } = await validatePhaseMappingSave(body, modelRouter.getPhaseMapping());`
  - shapeErrors ⇒ 400 `{ error: '阶段偏好格式错误：...', invalidKeys }`；
  - routingProblems ⇒ 400 `{ error: '阶段偏好未保存：...', details }`；
  - 通过后 `await modelRouter.setPhaseMapping(body as ...)`；
  - 保留既有 200 `{success:true}` 与 500 catch。

### Task 3：验证与交付

- 运行 `phaseMappingValidation.test.ts` + `taskRoutingValidation.test.ts` + 相关模型回归、`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #320`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖形状错误短路、三类不可用目标、有效目标、历史坏值不阻断；接线测试锁定顺序。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 历史坏值阻断新保存 | `pickChangedTaskAssignments` 只校验改动键（与任务分工一致） |
| 前端错误展示 | TaskAssignment catch 已读取 http 错误消息；400 响应含可读 `error` 字符串 |
| null/undefined 清空阶段 | `findInvalidTaskAssignmentValues` 允许 null/undefined；`validateTaskRoutingTargets` 只校验非空字符串；`setPhaseMapping` 对 falsy 删除配置 |
| 类型断言 | body 形状校验通过后 cast 为 `Partial<Record<PdcaPhase,string>>`，运行时与既有语义一致 |

## 6. 明确不做

- 不改 `ModelRouter.setPhaseMapping` 持久化逻辑。
- 不改任务分工校验口径。
- 不改前端 TaskAssignment UI。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #320）
- `ModelRuntimeAPI.ts`：导出 `validatePhaseMappingSave(body, current, deps?)`（形状校验 → 仅校验改动键的可用性）；`handleSavePhaseMapping` 接入该函数，非法形状/不可用目标返回 400 可读错误，全部通过才 `setPhaseMapping`。
- 新增 `phaseMappingValidation.test.ts`：形状错误短路、三类不可用目标、有效目标、历史坏值不阻断、handler 顺序接线。
- 验证：定向回归 **35 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（2 个 memory 测试与 `tests/plugins/npmDistributorInstallLayout.test.ts` 既有类型错误）阻断，本次改动文件无类型报错。
