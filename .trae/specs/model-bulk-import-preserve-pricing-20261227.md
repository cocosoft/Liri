# 批量导入保留已有模型定价修复方案

- Issue: [#300](https://github.com/cocosoft/Liri/issues/300) `[bug] 批量导入已有模型会把手工/官方定价重置为 0（input/output 无条件写 0）`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `app/src/ai/api/ModelAPI.ts`
  - `app/tests/ai/modelBulkImportPricing.test.ts`（新增）

## 1. 目标与根因

`handleBulkImportModels` 对每个 modelId 无条件 `upsertPricing({ inputCostPerMillion: 0, outputCostPerMillion: 0 })`，已有模型走 UPDATE 会覆盖原价格。前端导入当前页全部模型不过滤已有项 ⇒ 已配置手工/官方价格的模型价格归零。

**成功标准**：批量导入已有模型保留原 input/output 价格；新模型仍以 0/0 落入 `providerId`；其它字段（pricingSource/isCustom/capabilities 等）保持 `upsertPricing` 现有保留语义。

## 2. 实施原则

- 抽出纯映射函数 `buildBulkImportPricingParams(modelId, providerId, existing?)`，最小改动 handler 循环；不改前端。
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `app/tests/ai/modelBulkImportPricing.test.ts`：
  - 导入 helper `buildBulkImportPricingParams`；
  - existing `{ inputCostPerMillion: 1.5, outputCostPerMillion: 2.5 }` ⇒ 返回参数 `inputCostPerMillion: 1.5`、`outputCostPerMillion: 2.5`、`modelId`/`providerId` 正确；
  - 无 existing ⇒ 0/0；
  - 源码接线断言 `handleBulkImportModels` 中先 `getPricing(modelId)` 并调用 helper（避免只抽函数未接入）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelAPI.ts`：
  - `export function buildBulkImportPricingParams(modelId: string, providerId: string | undefined, existing?: { inputCostPerMillion: number; outputCostPerMillion: number }): UpsertPricingParams`（返回 `{ modelId, providerId, inputCostPerMillion: existing?.inputCostPerMillion ?? 0, outputCostPerMillion: existing?.outputCostPerMillion ?? 0 }`）；
  - handler 循环内：
    ```ts
    const existing = await modelPricingService.getPricing(modelId);
    await modelPricingService.upsertPricing(
      buildBulkImportPricingParams(modelId, providerId, existing)
    );
    ```

### Task 3：验证与交付

- 运行新测试 + 相关定价/模型管理回归、`app` typecheck（若被并行改动阻断则如实记录）、改动文件 ESLint；提交修复（`Fixes #300`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖已有/新建价格参数；接线断言防止 helper 未接入。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| existing 为 undefined/0 | `?? 0` 保持新建 0 价格 |
| 已有模型 providerId 仍被改绑 | 本次保留现有语义（导入目标绑定）；仅修复价格丢失；如需保留原绑定另行评估 |
| 未传 pricingSource/isCustom | `upsertPricing` 保留旧值（#83 已验证） |

## 6. 明确不做

- 不改前端导入过滤/UI。
- 不改 `upsertPricing` SQL。
- 不处理模型跳过/重复导入计数语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #300）
- `ModelAPI.ts`：导出 `buildBulkImportPricingParams(modelId, providerId, existing?)`，已有模型保留 `existing.inputCostPerMillion/outputCostPerMillion`，新模型仍 0/0；`handleBulkImportModels` 循环先 `getPricing(modelId)` 再构造参数并 upsert。
- 新增 `modelBulkImportPricing.test.ts`：已有价格保留、新模型 0/0、接线顺序断言。
- 验证：定向回归 **12 pass / 0 fail**；改动文件 ESLint 0 error；`app` typecheck 被工作区并行改动（`tests/memory/memoryMaintenanceSummaryCache.test.ts:44`）阻断，本次改动文件无类型报错。
