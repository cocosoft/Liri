# 已禁用模型切换/默认模型保护修复方案

- Issue: [#776](https://github.com/cocosoft/Liri/issues/776) `[bug] 已禁用模型仍可在模型切换器选择并设为当前/默认模型`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `client/src/components/modelAdmin/ModelSwitcher.tsx`
  - `app/tests/ai/disabledModelSwitchGuard.test.ts`（新增）
  - `client/src/tests/modelSwitcherEnabledFilter.test.ts`（新增）

## 1. 目标与根因

`GET /v1/models` 返回 `enabled=false` 模型；`ModelSwitcher` 仅过滤 `type==='chat'`；`handleSwitchModel`/`handleSetDefaultModel` 均未检查 `record.enabled`，导致禁用模型可被切换/设为默认并写入当前模型状态。

**成功标准**：
- 后端 `handleSwitchModel`/`handleSetDefaultModel` 在 `enabled === false` 时返回 400，且在 Provider/`setModelName`/`setCurrentModel` 等副作用之前；
- 旧记录/测试桩缺少 `enabled` 字段时保持兼容（仅严格 `=== false` 拒绝）；
- 前端 `ModelSwitcher` 仅展示 `type === "chat" && enabled` 模型；
- 测试锁定后端守卫顺序与前端过滤。

## 2. 实施原则

- 与任务分工校验（`record.enabled` 为 false 拒绝）口径一致；
- 不修改 `/v1/models` 返回契约（仍返回全量含 enabled，管理页/定价页需要）；
- TDD 先行（源码接线测试）。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/disabledModelSwitchGuard.test.ts`：
  - 读取 `ModelRuntimeAPI.ts`，切片 `handleSwitchModel`、`handleSetDefaultModel`；
  - 断言两者均含 `record.enabled === false` 与 `400`/已禁用错误，且检查位置早于 `setModelName(` 与 `setCurrentModel(`（switch 中还需早于 `setDefaultProvider(`）。
- 新增 `client/src/tests/modelSwitcherEnabledFilter.test.ts`：
  - 读取 `ModelSwitcher.tsx`，断言过滤条件包含 `m.type === "chat" && m.enabled`（当前仅 `m.type === "chat"`，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelRuntimeAPI.ts`：
  - `handleSwitchModel`：record 找到后（`modelName` 之后）插入：
    ```ts
    if (record.enabled === false) {
      sendError(res, `模型 ${record.displayName || record.modelId} 已禁用，无法切换`, 400);
      return;
    }
    ```
  - `handleSetDefaultModel`：record 找到后、`setModelName` 前插入同类校验返回 400。
- `ModelSwitcher.tsx`：`setModels(all.filter((m) => m.type === "chat" && m.enabled))`。

### Task 3：验证与交付

- 运行新测试 + `model*` 相关 client/app 回归；`client` typecheck、改动文件 ESLint、`app` typecheck（若被并行改动阻断则如实记录）；提交 `Fixes #776`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 后端守卫存在且顺序早于所有当前模型/Provider 副作用；前端过滤禁用模型。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧测试桩记录无 enabled 字段被误拒 | 仅 `record.enabled === false` 拒绝 |
| 任务分工/当前模型口径 | 与 `validateTaskRoutingTargets` 的 `!record.enabled` 校验一致 |
| 管理页仍需要显示禁用模型 | 不改 `/v1/models` 返回；仅切换器过滤与切换 API 守卫 |

## 6. 明确不做

- 不改 `/v1/models` 列表返回契约。
- 不改禁用模型的启用/停用切换接口。
- 不改任务分工校验实现。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #776）
- `ModelRuntimeAPI.ts`：`handleSwitchModel` 与 `handleSetDefaultModel` 在查到 record 后增加 `record.enabled === false` 守卫，返回 400（含已禁用提示），位置早于 `setDefaultProvider`/`setModelName`/`setCurrentModel`。
- `ModelSwitcher.tsx`：模型列表过滤条件改为 `m.type === "chat" && m.enabled`，不再展示已禁用聊天模型。
- 新增 `disabledModelSwitchGuard.test.ts`（后端守卫与顺序）与 `modelSwitcherEnabledFilter.test.ts`（前端过滤）。
- 验证：后端定向回归 **13 pass / 0 fail**；前端定向回归 **5 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
