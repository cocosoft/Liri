# 定价面板手工定价标记修复方案

- Issue: [#229](https://github.com/cocosoft/Liri/issues/229) `[bug] 定价面板手工定价写入 pricingSource=custom 且未标记 isCustom：官方同步覆盖手工价、记录无法删除`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/usage/PricingPanel.tsx`
  - `client/src/services/usageService.ts`
  - `app/src/ai/api/PricingAPI.ts`
  - `app/src/ai/models/ModelPricingService.ts`
  - 测试：`client/src/components/usage/__tests__/PricingPanel.test.tsx`、`app/tests/ai/modelPricingUpsert.test.ts`、`app/tests/contracts/modelManagementEditContract.test.ts`

## 1. 目标与根因

定价面板将手工定价写成 `pricingSource:"custom"`（非规范枚举，官方同步/徽标只认 `manual`），且新增记录未标 `isCustom`、PricingAPI 未透传 `isCustom` ⇒ 手工价格会被官方同步覆盖、新增记录无法删除。历史 `custom` 记录也无兼容。

**成功标准**：定价面板保存统一写 `pricingSource:"manual"`；新增记录 `is_custom=1`（可删、显示自定义），编辑已有记录保留原 `isCustom`；历史 `pricing_source='custom'` 读取归一为 `manual`。

## 2. 实施原则

- 最小外科改动；不改变官方同步策略（仍只跳过 manual），通过正确写入 manual 保护手工价格。
- 复用 `upsertPricing` 既有 `isCustom` 语义（未传保留旧值，Issue #83 已支持）。
- TDD：组件测试 + 后端 service/契约测试先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 客户端新增 `client/src/components/usage/__tests__/PricingPanel.test.tsx`：
  - mock `usageService`（listPricing/upsertPricing/removePricing）、`configStore`（theme light）、`handleClientError`、`react-i18next`（t 返回 key）；
  - 测试新增：点「添加定价」→ 填 modelId/输入输出价格 → 保存 ⇒ `upsertPricing` 调用参数含 `pricingSource:"manual"`、`isCustom:true`；
  - 测试编辑已有记录（records 含 `isCustom:false`）：点编辑 → 保存 ⇒ `pricingSource:"manual"` 且参数不含 `isCustom`（或为 undefined）。
- 后端：
  - `app/tests/ai/modelPricingUpsert.test.ts` 追加：`upsertPricing({pricingSource:'custom'})` 后 `getPricing` 返回 `pricingSource:'manual'`；
  - `app/tests/contracts/modelManagementEditContract.test.ts` 追加：`PricingAPI.handleUpsertPricing` 需传递 `isCustom`。
- 先运行确认失败（RED）。

### Task 2：实现

- `client/src/components/usage/PricingPanel.tsx`：
  - `emptyForm.pricingSource="manual"`；`handleEdit` 使用 `"manual"`；
  - `handleSave` 计算 `const modelId=form.modelId.trim(); const exists=records.some(r=>r.modelId===modelId);`，payload `pricingSource:"manual"` 且 `...(exists ? {} : { isCustom: true })`。
- `client/src/services/usageService.ts`：`upsertPricing` 参数类型补 `isCustom?: boolean`。
- `app/src/ai/api/PricingAPI.ts`：`upsertPricing` 调用补 `isCustom: body.isCustom as boolean | undefined`。
- `app/src/ai/models/ModelPricingService.ts`：`rowToRecord` 中 `pricingSource` 将 `'custom'` 归一为 `'manual'`。

### Task 3：验证与交付

- 运行前后端定向测试、`app`/`client` typecheck、改动文件 ESLint；提交修复（`Fixes #229`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 组件测试锁定新增/编辑 payload 差异；后端测试锁定历史 custom 归一与 API 透传。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 编辑内置模型被误标自定义 | 仅新增（记录不存在）传 `isCustom:true`；编辑不传由 upsert 保留原值 |
| 历史 custom 数据 | 读取归一 manual，后续保存自动写回 manual |
| 其他调用方使用 Pricing API 不传 isCustom | 未传时沿用 upsert 现有默认/保留语义，兼容 |

## 6. 明确不做

- 不改官方价格同步逻辑（仍只保护 manual）。
- 不改 PricingPanel UI 结构/文案键。
- 不清理历史 DB 中 `custom` 值（读取归一兼容即可）。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #229）
- `PricingPanel.tsx`：保存统一提交 `pricingSource:"manual"`；按当前列表判断新增/编辑，新增附带 `isCustom:true`，编辑不传 `isCustom`（保留原值）；`emptyForm`/`handleEdit` 同步 manual。
- `usageService.ts`：`upsertPricing` 参数类型补 `isCustom?: boolean`。
- `PricingAPI.ts`：`handleUpsertPricing` 透传 `isCustom: body.isCustom as boolean | undefined`。
- `ModelPricingService.ts`：`rowToRecord` 将历史 `pricingSource='custom'` 归一为 `manual`（官方同步保护 + 徽标 + 可删）。
- 测试：`PricingPanel.test.tsx`（新增 manual+isCustom / 编辑 manual 不传 isCustom）、`modelPricingUpsert.test.ts`（历史 custom 归一）、契约测试（PricingAPI 透传 isCustom）。
- 验证：前端定向回归 **26 pass / 0 fail**；后端定向回归 **13 pass / 0 fail**；`app`/`client` typecheck 通过；改动文件 ESLint 0 error（PricingPanel 仅存 1 条既有 hook warning）。
