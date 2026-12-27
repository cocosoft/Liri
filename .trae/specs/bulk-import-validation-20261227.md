# 批量导入模型请求校验修复方案

- Issue: [#934](https://github.com/cocosoft/Liri/issues/934) `[bug] 批量导入模型未校验/去重 modelIds 与 providerId：空串脏记录、重复计数失真`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/modelMutationValidation.ts`
  - `app/src/ai/api/ModelAPI.ts`
  - `app/tests/ai/bulkImportValidation.test.ts`（新增）

## 1. 目标与根因

`handleBulkImportModels` 对 `modelIds` 仅检查数组非空，空/空白字符串会入库为脏记录、非字符串静默跳过、重复项重复导入并虚增 `imported`；`providerId` 未校验类型/非空。

**成功标准**：
- `validateBulkImportModelsPayload`：顶层对象、`modelIds` 非空数组且每项非空字符串（trim 后去重保序）、`providerId` 可选非空字符串；
- handler 解析 body 后立即校验，失败 400 且早于 initialize/getPricing/upsert；使用校验后的 modelIds/providerId 计数；
- 单测 + 源码接线测试锁定；既有批量导入价格契约测试保持通过。

## 2. 实施原则

- 校验逻辑放入既有 `modelMutationValidation.ts`；错误响应 400；
- 不改变 `buildBulkImportPricingParams` 语义（保留 existing 价格）；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/bulkImportValidation.test.ts`：
  - 导入 `validateBulkImportModelsPayload`（不存在 ⇒ RED）；
  - 非法：null/数组、modelIds 非数组/空数组/含非字符串/含空串/纯空白串、providerId 非字符串/空串/纯空白 ⇒ `ok:false`；
  - 合法：`{modelIds:[' m-1 ','m-2','m-1'], providerId:'p-1'}` ⇒ `{modelIds:['m-1','m-2'],providerId:'p-1'}`；无 providerId 合法；
  - 源码接线：handleBulkImportModels 块包含 validate 调用与 `sendError(res, validation.message, 400)`，失败分支早于 `getPricing(modelId)` 与 `upsertPricing(`。
- 先运行确认失败（RED）。

### Task 2：实现

- `modelMutationValidation.ts` 新增 `BulkImportModelsPayload` 与 `validateBulkImportModelsPayload(value)`：
  - 校验顶层对象；
  - `modelIds` 数组非空、逐项 string 且 trim 非空；trim 后去重保序；
  - `providerId` 若提供须 string 且 trim 非空（保留原值或 trim？实现取 trim 后非空判断，保留原字符串？为防空白绑定，建议 trim 后保存 trimmed providerId）；
  - 返回 `{ok:true,payload}` 或 `{ok:false,message}`。
- `ModelAPI.handleBulkImportModels`：
  - parse body 后立即校验（在 import ModelRegistry/initialize 前），失败 `sendError(res, validation.message, 400); return;`；
  - 使用 `validation.payload.modelIds` / `providerId` 循环，`imported++` 对应唯一模型数。

### Task 3：验证与交付

- 运行 `bulkImportValidation` + `modelBulkImportPricing`、`modelMutationValidation`、`pricingPayloadValidation`、`apiPaginationParsing`、`modelPricingUpsert`、`modelDeleteCleanup`、`contracts/modelManagementEditContract`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #934`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 纯校验覆盖边界/去重/trim；接线测试锁定 400 在 DB 查询/写入之前。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 原有调用方含重复 ID | 去重后只导入一次、计数准确；保留首次顺序 |
| 含非字符串/空项旧调用方 | 返回 400 明确提示（替代静默跳过/脏写入） |
| providerId 空白 | trim 后保存，避免绑定空白供应商 |
| 既有 #300 契约 | 仍先 getPricing 再 buildBulkImportPricingParams(..., existing) |

## 6. 明确不做

- 不验证 providerId 是否对应现有/启用供应商（后续可另案，当前保持只校验格式）。
- 不改 UI 批量导入交互。
- 不改其它模型接口。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #934）
- `modelMutationValidation.ts` 新增 `BulkImportModelsPayload` / `validateBulkImportModelsPayload`：顶层对象、modelIds 非空数组且逐项非空字符串、trim 去重保序、providerId 可选非空字符串（trim 保存）。
- `ModelAPI.handleBulkImportModels`：解析 body 后立即校验，失败 400 且早于 ModelRegistry import/initialize/getPricing/upsert；使用校验后的唯一 modelIds 与 providerId 循环导入计数。
- 新增 `bulkImportValidation.test.ts` 覆盖非法/合法/去重/接线；既有 `modelBulkImportPricing` #300 契约保持通过。
- 验证：模型管理定向回归 **26 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/infrastructure/http/webSocketUpgradeAuth.test.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
