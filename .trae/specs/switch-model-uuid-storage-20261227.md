# 模型切换 UUID 持久化修复方案

- Issue: [#1139](https://github.com/cocosoft/Liri/issues/1139) `[bug] POST /v1/models/switch 按模型名切换时把模型名而非 UUID 写入 current/default 配置`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/tests/ai/switchModelUuidStorage.test.ts`（新增）

## 1. 目标与根因

`handleSwitchModel` 支持传 UUID 或模型名，但调用 `modelRouter.setCurrentModel(modelId, modelName)` 直接使用原始入参；传模型名时把模型名写入 `current`/`default` 配置行，违背 UUID 契约，且删除模型时按 UUID 引用清理会漏掉。

**成功标准**：
- `handleSwitchModel` 持久化使用 `record.id`（UUID）：`setCurrentModel(record.id, modelName)`；
- body `modelId` 必须为非空字符串（trim），否则 400 `modelId 不能为空`；
- 响应 `data.modelId` 仍返回 UUID `record.id`；
- 源码契约测试锁定以上行为；既有路由测试回归。

## 2. 实施原则

- 最小改动；不改变模型名/UUID 兼容解析逻辑与响应格式；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/switchModelUuidStorage.test.ts`：
  - 源码切片 `handleSwitchModel` 至 `handleGetTaskDefinitions`；
  - 包含 `setCurrentModel(record.id, modelName)`；
  - 不包含 `setCurrentModel(modelId, modelName)`（当前存在，RED）；
  - 包含 `modelId 不能为空` 与 400 分支（当前缺失，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelRuntimeAPI.ts` `handleSwitchModel`：
  - `const body = (await parseBody(req)) as Record<string, unknown>;`
  - `const rawModelId = body.modelId; const modelId = typeof rawModelId === 'string' ? rawModelId.trim() : ''; if (!modelId) { sendError(res, 'modelId 不能为空', 400); return; }`
  - `await modelRouter.setCurrentModel(record.id, modelName);`

### Task 3：验证与交付

- 运行新测试 + `resolveModelRoute`、`resolveModelRouteExplicitAsync`、`ModelRouterSetTasks`、`modelConfigRefs`、`appConfigSource`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #1139`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 契约测试锁定 UUID 存储与入参校验；路由/配置引用回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 传模型名调用方 | 仍解析 record，只持久化改用 record.id；响应仍返回 record.id（前端 currentModelId 恒 UUID） |
| 旧配置已存模型名 | 本修复只保证新写入 UUID；既有 `ModelRouter.resolve` 仍兼容模型名读取 |
| modelId 前后空白 | trim 后查询，避免空串进入 DB |
| 非字符串 modelId | 400 明确错误，避免 SQL 绑定异常/404 |

## 6. 明确不做

- 不改 `ModelRouter.setCurrentModel` 实现。
- 不改 `handleSetDefaultModel`（已传 record.id）。
- 不迁移历史以模型名存储的配置行。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1139）
- `ModelRuntimeAPI.ts`：`handleSwitchModel` 解析 body 后校验 `modelId` 非空字符串（trim）否则 400；持久化改为 `setCurrentModel(record.id, modelName)`（统一 UUID），响应仍返回 `record.id`。
- 新增 `switchModelUuidStorage.test.ts` 锁定 UUID 持久化与 400 校验接线。
- 验证：模型切换/路由定向回归 **19 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
