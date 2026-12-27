# 模型连通性测试 Provider 定位修复方案

- Issue: [#209](https://github.com/cocosoft/Liri/issues/209) `[bug] 模型连通性测试 Provider 定位错配：DB UUID 查不到 db:uuid 注册项，新手指引完成步恒失败`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelRuntimeAPI.ts`
  - `app/tests/ai/modelTestProviderLookup.test.ts`（新增）

## 1. 目标与根因

`handleTestModel` 用 DB UUID 作为 `providerId` 直接 `providerRegistry.has/get(providerId)`，但 DB 同步 Provider 注册 key 为 `db:<uuid>`，`has(rawUuid)` 恒 false ⇒ 400 `Provider … 未找到`；`modelAdminService.testConnection(modelId)` 只传 modelId 时也直接 400。`Plugin/ProviderRegistry` 已提供 `getByType` / `getByModel` 却未被使用。

**成功标准**：`POST /v1/models/test` 支持 DB UUID、直接 id、providerType、仅 modelId 四种定位方式；找不到才返回 400；新手指引完成步可正常触发真实连通性测试。

## 2. 实施原则

- 只改 Provider 定位：抽出纯函数 `resolveModelTestProvider` 供测试与 handler 共用；不改 `ProviderRegistry` 既有接口；不改前端调用方式。
- TDD：真实 `ProviderRegistry` 实例测试先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelTestProviderLookup.test.ts`：
  - 真实 `ProviderRegistry` 实例注册 fake provider id `db:provider-1`；
  - `resolveModelTestProvider('provider-1','m-1', registry)` ⇒ 返回该 provider（DB UUID → `db:` 前缀）；
  - `registry.setProviderTypeAlias('openai','db:provider-1')` 后 `resolveModelTestProvider('openai',undefined, registry)` ⇒ 返回该 provider（providerType 兼容）；
  - `registry.setModelMappings(new Map([['m-1','openai']]))` 后 `resolveModelTestProvider(undefined,'m-1', registry)` ⇒ 返回该 provider（仅 modelId 经 `getByModel`）；
  - 未知参数 ⇒ undefined。
- 先运行确认失败（RED，导出缺失）。

### Task 2：实现

- `ModelRuntimeAPI.ts` 导出 `ModelTestProviderLookup` 接口与 `resolveModelTestProvider(providerId, modelId, registry)`：
  1. providerId 存在：先 `has('db:'+providerId)` → `get`；再 `has(providerId)` → `get`；再 `getByType(providerId)`；
  2. 否则/未命中且 modelId 存在：`getByModel(modelId)`；
  3. 返回 `AIProvider | undefined`。
- `handleTestModel` 改用 helper；无 provider 保持 400 错误信封。

### Task 3：验证与交付

- 运行新测试 + 相关模型测试；`app` typecheck（若被并行改动阻断则记录）、改动文件 ESLint；提交修复（`Fixes #209`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试覆盖 `db:uuid` / 直接 id / providerType / modelId 四条解析路径与未知回退。
- 不改变 chat/trackUsage/成功与失败响应结构。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 多 Provider 同类型时选错 | 与 `ProviderRegistry.getByType` 既有口径一致；providerId 精确命中优先 |
| getByModel 依赖同步映射 | handler 先 `syncDBProvidersToRegistry()`（顺序不变） |
| 400 文案变化 | 保持 `Provider ${providerId ?? modelId} 未找到` 可读提示 |

## 6. 明确不做

- 不改 `LLMSetupGuide` / `modelService.test` 前端调用。
- 不改 chat 测试请求参数/ping 内容。
- 不改 `ProviderRegistry` / `ProviderSyncService` 注册语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #209）
- `ModelRuntimeAPI.ts`：导出 `resolveModelTestProvider(providerId, modelId, registry)`，按 `db:<uuid>` → 直接 id → `getByType(providerType)` → `getByModel(modelId)` 四级解析；`handleTestModel` 改用该函数，未找到仍返回 400 错误信封。
- 新增 `modelTestProviderLookup.test.ts`：真实 `ProviderRegistry` 覆盖 DB UUID、providerType、仅 modelId、legacy 直接 id 与未知回退。
- 验证：相关定向回归 **15 pass / 0 fail**；`app` typecheck 通过；改动文件 ESLint 0 error。
