# 模型创建/更新 API 输入校验修复方案

- Issue: [#922](https://github.com/cocosoft/Liri/issues/922) `[bug] 模型创建/更新 API 缺少输入校验：空 modelId/负价格/非法字段可入库或 500`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/modelMutationValidation.ts`（新增）
  - `app/src/ai/api/ModelAPI.ts`
  - `app/tests/ai/modelMutationValidation.test.ts`（新增）

## 1. 目标与根因

`handleCreateCustomModel` / `handleUpdateModel` 直接强转 body 字段，缺少数值/类型/枚举校验，非法输入可污染 DB 或引发 500；create 的 `maxPixels || undefined` 丢失显式 0。

**成功标准**：
- 纯校验 `validateCreateModelPayload` / `validateUpdateModelPayload`：顶层对象、modelId 非空 trim、可选字符串类型、capabilities string[]、contextWindow/maxOutputTokens 正整数、maxPixels 非负整数、价格字段 finite `>=0`、billingMode 枚举、timeBasedPricing 数组结构、isCustom boolean、pricingSource string；
- 两个 handler 在校验失败时返回 400 且早于 `upsertPricing`；成功使用校验后的 payload；
- create 默认值（contextWindow 200000 / maxOutputTokens 4096 / 价格 0）保持，maxPixels 显式 0 保留；update 仅更新提供字段并保留 price→manual 逻辑。

## 2. 实施原则

- 校验独立纯模块，handler 仅接线；错误响应 `sendError(...,400)`；
- 不改 ModelPricingService/DB schema；未知字段忽略；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelMutationValidation.test.ts`：
  - 导入 `validateCreateModelPayload` / `validateUpdateModelPayload`（不存在 ⇒ RED）；
  - create 非法：null/数组/空或非字符串 modelId、空 providerId、负/非整数 contextWindow/maxOutputTokens、负/小数 maxPixels、负/NaN 价格、非 string[] capabilities、非法 billingMode/timeBasedPricing/isCustom ⇒ `ok:false`；
  - create 合法最小/完整（maxPixels:0、timeBasedPricing 合法项）⇒ `ok:true` 且归一；
  - update 非法同类字段 ⇒ `ok:false`；合法部分更新仅保留已知字段；
  - 源码接线：两个 handler 含对应 validate 调用与 `sendError(res, validation.message, 400)`，且失败分支早于 `upsertPricing(`。
- 先运行确认失败（RED）。

### Task 2：实现

- 新增 `modelMutationValidation.ts`：
  - types `ModelCreatePayload` / `ModelUpdatePayload` / `Result`；
  - 内部 helpers：`isPlainObject`、`validateMetaFields`（displayName/providerId/capabilities/isCustom/pricingSource）、`validateNumericFields`（正整数、非负整数、非负 finite、billingMode）、`validateTimeBasedPricing`；
  - `validateCreateModelPayload(value)`：校验 modelId（非空 trim）+ 通用字段 + isCustom；
  - `validateUpdateModelPayload(value)`：校验顶层对象 + 通用字段 + pricingSource。
- `ModelAPI.ts`：
  - create：parseBody 后立即校验，失败 400 return；用 `payload.modelId` 与 payload 默认值构造 upsert/discoverModel 参数（`maxPixels: payload.maxPixels`）；
  - update：parseBody 后立即校验，失败 400 return；`Object.assign(params, payload)` 合并字段；`pricingSource` 优先 payload，否则任一价格相关字段提供时置 manual。

### Task 3：验证与交付

- 运行新测试 + `pricingPayloadValidation`、`apiPaginationParsing`、`modelPricingUpsert`、`modelBulkImportPricing`、`modelDeleteCleanup`、`contracts/modelManagementEditContract`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #922`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 纯校验覆盖所有字段边界；接线测试锁定 400 先于 upsert。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 既有调用方传数字字符串（如 contextWindow:"128000"） | 严格 number + integer；前端均传 number，非法字符串拒绝 |
| create maxPixels 0 行为变化 | 显式 0 保留（0=未配置，可清空既有），符合语义 |
| update 未知字段 | 忽略（仅赋 payload 已知字段） |
| 时间价格形状 | 校验 start/end 字符串与可选非负价格字段，避免脏结构进入计费 |

## 6. 明确不做

- 不改 `ModelPricingService` 内部 SQL/合并逻辑。
- 不改 `handleBulkImportModels`（后续可复用校验）。
- 不改 `PricingAPI`（#848 已做）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #922）
- 新增 `modelMutationValidation.ts`：`validateCreateModelPayload` / `validateUpdateModelPayload` 严格校验 modelId、字符串字段、capabilities、contextWindow/maxOutputTokens 正整数、maxPixels 非负整数、价格字段非负 finite、billingMode 枚举、timeBasedPricing 数组结构、isCustom boolean、pricingSource string；返回仅已知字段 payload。
- `ModelAPI.ts`：create/update handler 解析 body 后立即校验，失败 400 且早于 upsertPricing；create 用校验 payload（默认 200000/4096/0，显式 maxPixels 0 保留）；update 用 `Object.assign(params,payload)` 合并并保留 price→manual 逻辑。
- 新增 `modelMutationValidation.test.ts` 覆盖 create/update 边界与 handler 接线。
- 验证：模型管理定向回归 **23 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
