# 模型切换/默认模型持久化顺序与供应商绑定修复方案

- Issue: [#1162](https://github.com/cocosoft/Liri/issues/1162) `[bug] 模型切换/设为默认持久化前修改运行态，且默认供应商可被错误 providerId 覆盖`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/tests/ai/modelSwitchOrdering.test.ts`（新增）

## 1. 目标与根因

1. `handleSwitchModel` / `handleSetDefaultModel` 在 `setCurrentModel` DB 持久化前先改 `ProviderRegistry` 默认供应商 / `CoreAPI` 模型名，DB 失败会留下半更新运行态；
2. `handleSetDefaultModel` 未校验 modelId/providerId 类型，且默认供应商采用调用方 `providerId` 而非模型记录的 `record.providerId`，可能设错默认供应商。

**成功标准**：
- 两个 handler 均先 `await modelRouter.setCurrentModel(...)`，成功后再更新 CoreAPI/ProviderRegistry；
- `handleSetDefaultModel` 校验 modelId 非空字符串（trim）、providerId 可选字符串；非法 400；
- 默认供应商使用 `record.providerId || providerId`；
- 源码契约测试锁定顺序/校验/供应商来源；既有路由测试回归。

## 2. 实施原则

- 最小改动，保持响应格式与既有解析逻辑；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelSwitchOrdering.test.ts`：
  - `handleSwitchModel` 块：`setCurrentModel(record.id, modelName)` 索引早于 `setDefaultProvider(` 与 `setModelName(`（当前相反，RED）；
  - `handleSetDefaultModel` 块：含 `typeof rawModelId === 'string'`、`modelId 不能为空`、`record.providerId || providerId`；`setCurrentModel(record.id, record.modelId)` 早于 `setModelName(`（当前相反，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `handleSwitchModel`：持久化 `await modelRouter.setCurrentModel(record.id, modelName)` 提前到 `providerRegistry.setDefaultProvider` / `getCoreAPI().setModelName` 之前。
- `handleSetDefaultModel`：
  - body 改 `Record<string, unknown>`；`rawModelId` 类型校验 + trim；缺失 400；`providerId` 可选类型校验/trim；
  - 先 `await modelRouter.setCurrentModel(record.id, record.modelId)`，再 `getCoreAPI().setModelName` 与 provider 设置；
  - provider 使用 `const effectiveProviderId = record.providerId || providerId;`（若非空再解析 registryId）。

### Task 3：验证与交付

- 运行新测试 + `switchModelUuidStorage`、`resolveModelRoute`、`resolveModelRouteExplicitAsync`、`ModelRouterSetTasks`、`modelConfigRefs`、`appConfigSource`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #1162`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 源码契约测试锁定持久化顺序、输入校验与默认供应商来源；既有切换 UUID 测试/Swagger 路由回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| providerId 合法但与模型不匹配 | 优先 record.providerId（DB 事实源），忽略不匹配调用方值 |
| providerId 非字符串 | 400 明确错误 |
| modelId 空白 | trim 后校验为空返回 400 |
| setCurrentModel 成功后内存更新抛错 | 概率极低；catch 返回 500，DB 已持久化（可重试/下次启动恢复） |
| 既有调用方传 providerId | record.providerId 为空时仍回退使用调用方 providerId |

## 6. 明确不做

- 不改 ModelRouter.setCurrentModel 实现。
- 不改 ProviderRegistry/CoreAPI 接口。
- 不新增响应字段。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1162）
- `ModelRuntimeAPI.ts`：`handleSwitchModel` 先 `await setCurrentModel(record.id, modelName)` 成功后再更新 `ProviderRegistry` 默认供应商与 CoreAPI 模型名；`handleSetDefaultModel` 校验 modelId 非空字符串与 providerId 可选字符串（400），先持久化再更新运行态，默认供应商优先使用 `record.providerId || providerId`。
- 新增 `modelSwitchOrdering.test.ts` 锁定顺序、校验与供应商来源。
- 验证：模型切换/路由定向回归 **21 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
