# 模型写操作即时刷新 Provider 模型映射方案

- Issue: [#487](https://github.com/cocosoft/Liri/issues/487) `[bug] 模型增删改/批量导入后未即时刷新 ProviderRegistry 模型映射：最长 5 秒陈旧`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelAPI.ts`
  - `app/tests/ai/modelMutationProviderSync.test.ts`（新增）

## 1. 目标与根因

模型写路径（新增/更新/批量导入/删除）只刷新 ModelRegistry 与 ModelRouter UUID 缓存，未调用 `syncDBProvidersToRegistry()` 重建 `ProviderRegistry` 模型→Provider 映射，最长 5 秒依赖 TopologyWatcher 兜底，期间即时聊天/切换可能失败或误路由。

**成功标准**：四个写路径在 DB 变更成功后 best-effort 调用 `refreshProviderModelMappings()`（内部 `syncDBProvidersToRegistry()`），响应前映射已刷新；失败仅 warning 不阻断响应；既有 CRUD/清理行为不变。

## 2. 实施原则

- 不改变写路径返回结构/错误语义；helper 内部 try/catch warning。
- 复用 `syncDBProvidersToRegistry`（幂等指纹 + 全量模型映射重建）。
- TDD：源码接线测试先失败。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelMutationProviderSync.test.ts`：
  - 读取 `ModelAPI.ts`：
    - helper `refreshProviderModelMappings` 存在，内部 import `../providers/ProviderSyncService.js` 并调用 `syncDBProvidersToRegistry()`，有 warning 兜底；
    - `handleCreateCustomModel` / `handleUpdateModel` / `handleBulkImportModels` / `cleanupDeletedModelArtifacts` 各代码块均包含 `refreshProviderModelMappings()` 调用；
    - 调用发生在 upsert/delete 成功之后（按块内相对位置断言，例如 handleUpdateModel 中 `upsertPricing` 在 helper 之前；cleanup 中 helper 在函数体）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelAPI.ts`：
  - 新增 `async function refreshProviderModelMappings(): Promise<void>`（logger.warning on error）；
  - `handleCreateCustomModel`：upsert 成功后、响应前调用；
  - `handleUpdateModel`：upsert 成功后、响应前调用；
  - `handleBulkImportModels`：循环 upsert 完成后、响应前调用；
  - `cleanupDeletedModelArtifacts`：清理步骤中调用（与 refreshDbPricing/invalidateUuidCache/cleanupTaskRef 并列）。

### Task 3：验证与交付

- 运行新测试 + `modelDeleteCleanup` / `modelOverrideCleanup` / `modelBulkImportPricing` / `providerExactModelMapping` / 模型管理契约回归；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #487`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定 helper 实现与四处调用点；现有删除/定价/映射测试不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| sync 失败影响主流程 | helper 内 catch warning，不抛错 |
| 额外 DB/同步开销 | sync 对未变化 Provider 用指纹跳过重建；仅一次模型映射查询（本地 SQLite） |
| 循环依赖 | ModelAPI 动态 import ProviderSyncService（既有写路径也动态 import） |
| delete cleanup 中删除模型已无映射 | sync 读取当前 model_registry（已删）重建，无副作用 |

## 6. 明确不做

- 不改 `TopologyWatcher` 轮询（仍作为外部 DB 变更兜底）。
- 不改 `syncDBProvidersToRegistry` 实现。
- 不改定价面板 `PricingAPI.handleDeletePricing`（已动态调用 `cleanupDeletedModelArtifacts`，间接覆盖）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #487）
- `ModelAPI.ts`：新增 `refreshProviderModelMappings()`（动态调用 `syncDBProvidersToRegistry()`，失败 warning）；`handleCreateCustomModel` / `handleUpdateModel` / `handleBulkImportModels` / `cleanupDeletedModelArtifacts` 在 DB 写入成功后调用，响应前即时重建 ProviderRegistry 模型→Provider 映射。
- 新增 `modelMutationProviderSync.test.ts`：helper 实现与四处写路径接线顺序断言（upsert 之后、删除 helper 内）。
- 验证：定向回归 **17 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`src/entrypoints/mcp-memory.ts` 既有类型错误）阻断，本次改动文件无类型报错。
