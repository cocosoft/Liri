# 定价写入 API 请求校验修复方案

- Issue: [#848](https://github.com/cocosoft/Liri/issues/848) `[bug] POST /v1/pricing 缺少请求校验：空 modelId/负价格/负倍率可入库或 500`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/pricingValidation.ts`（新增）
  - `app/src/ai/api/PricingAPI.ts`
  - `app/tests/ai/pricingPayloadValidation.test.ts`（新增）

## 1. 目标与根因

`PricingAPI.handleUpsertPricing` 直接强转 `body` 传入 `modelPricingService.upsertPricing`，未校验空 modelId/价格/倍率/字段类型，可产生脏记录或 500；前端 #834 校验不能替代后端单一事实源入口校验。

**成功标准**：
- 纯校验函数 `validatePricingUpsertPayload(value)`：校验顶层对象、modelId 非空 trim、input/output 必填 finite `>=0`、缓存价可选 finite `>=0`、costMultiplier 可选 finite `>0`、displayName/pricingSource string、isCustom boolean；返回仅含已知字段的 payload；
- `handleUpsertPricing` 校验失败返回 400，且在 `initialize`/`upsertPricing` 之前；成功使用校验后的 payload；
- 单测 + 源码接线测试锁定。

## 2. 实施原则

- 校验逻辑独立纯模块，handler 只接线；错误响应沿用 `sendError`（400）；
- 不改变合法请求的写入行为/字段含义；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/pricingPayloadValidation.test.ts`：
  - 导入 `validatePricingUpsertPayload`（当前不存在 ⇒ RED）；
  - 非法：null/数组/字符串、缺失/空串/非字符串 modelId、缺失/NaN/负数/非数字 input/output、负缓存读/写、0/负/NaN 倍率、非 string displayName/pricingSource、非 boolean isCustom ⇒ `ok:false`；
  - 合法最小 `{modelId:'  m-1 ', inputCostPerMillion:1, outputCostPerMillion:2}` ⇒ `ok:true`、modelId 为 `'m-1'`、可选字段省略；
  - 合法完整字段 ⇒ `ok:true` 且值保留；
  - 源码接线：PricingAPI 含 `validatePricingUpsertPayload(`、`sendError(res, validation.message, 400)`，且失败分支位置早于 `upsertPricing(`。
- 先运行确认失败（RED）。

### Task 2：实现

- 新增 `pricingValidation.ts`：
  - `PricingUpsertPayload` 接口；
  - `validatePricingUpsertPayload(value: unknown)` 按上述规则返回 `{ok:true,payload}` 或 `{ok:false,message}`；
  - `isPlainObject` / `isNonNegativeFinite` / `isPositiveFinite` 内部 helper。
- `PricingAPI.ts`：
  - import validator；
  - `handleUpsertPricing` 解析 body 后先校验，失败 `sendError(res, validation.message, 400); return;`；
  - 成功后用 `validation.payload` 调 `upsertPricing`。

### Task 3：验证与交付

- 运行新测试 + `apiPaginationParsing`、`modelPricingUpsert`、`modelBulkImportPricing`、`modelDeleteCleanup`、`contracts/modelManagementEditContract`；`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交 `Fixes #848`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖所有字段边界与 payload 归一；接线测试锁定 400 先于 upsert。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 旧调用方缺 input/output 被拒 | 契约 `UpsertPricingParams` 要求两者 number；前端/模型 API 均显式传值；缺失即非法 |
| 0 价格/0 缓存 | 允许 `>=0`（免费模型合法），仅拒绝负数/非 finite |
| 倍率 0 | 拒绝（`>0`），避免成本乘零 |
| 字符串数字 | 严格 number 类型拒绝，避免隐式转换歧义 |
| 未知字段 | 忽略（仅返回已知字段），避免破坏未来扩展调用方 |

## 6. 明确不做

- 不改 `ModelPricingService.upsertPricing` 内部实现/DB schema。
- 不改 `ModelAPI.handleUpdateModel`（后续如有需要另案）。
- 不新增定价字段。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #848）
- 新增 `pricingValidation.ts`：`validatePricingUpsertPayload` 校验请求体对象、modelId 非空 trim、input/output 必填 finite `>=0`、缓存价可选 finite `>=0`、costMultiplier 可选 finite `>0`、displayName/pricingSource string、isCustom boolean，返回归一 payload。
- `PricingAPI.handleUpsertPricing`：先校验，失败 `sendError(res, validation.message, 400)` 并 return（先于 initialize/upsertPricing）；成功使用 `validation.payload` 写入；`modelManagementEditContract.test.ts` 同步更新为校验后透传 isCustom/pricingSource 契约。
- 新增 `pricingPayloadValidation.test.ts` 覆盖非法/合法 payload 与 handler 接线顺序。
- 验证：定向回归 **19 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`agent-role-handlers.ts`、`tests/mcp`、`tests/memory`、`tests/tools/**` 既有类型错误）阻断，本次改动文件无类型报错。
