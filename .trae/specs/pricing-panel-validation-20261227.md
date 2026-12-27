# 定价面板表单校验反馈修复方案

- Issue: [#834](https://github.com/cocosoft/Liri/issues/834) `[bug] 定价面板保存非法输入静默返回，无校验提示且允许负价格/负倍率`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/usage/PricingPanel.tsx`
  - `client/src/i18n/locales/zh/base.ts`
  - `client/src/i18n/locales/en/base.ts`
  - `client/src/components/usage/__tests__/PricingPanel.test.tsx`

## 1. 目标与根因

`PricingPanel.handleSave` 对空 modelId / 非法 input/output 静默 return 无提示；负价格、负缓存价/负倍率未校验，非法倍率被 `|| 1.0` 静默吞掉。

**成功标准**：
- modelId 空 ⇒ 显示 `common.pricingModelIdRequired`，不提交；
- input/output 必须 finite 且 `>= 0`；缓存价（空串视 0）finite `>= 0`；倍率 finite `> 0`；非法 ⇒ 显示 `common.pricingInvalidCost`，不提交；
- 合法输入行为与 #229 既有测试一致（pricingSource manual / isCustom 规则不变）。

## 2. 实施原则

- 复用面板已有 `error` 状态与展示；新增 zh/en 文案 key；
- 不修改 `usageService`/后端定价 API；
- 扩展既有 `PricingPanel.test.tsx` 组件测试（TDD 先行）。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 扩展 `client/src/components/usage/__tests__/PricingPanel.test.tsx`：
  - 空 modelId 点击保存 ⇒ `screen.getByText("common.pricingModelIdRequired")` 存在，`upsertPricing` 未调用；
  - modelId 有值但 input/output 为空 / 非数字 / 负数 ⇒ `screen.getByText("common.pricingInvalidCost")` 存在，未调用；
  - 合法路径（既有 2 条）保持通过。
- 先运行确认失败（RED）。

### Task 2：实现

- `PricingPanel.tsx` `handleSave`：
  - `setError(null)`；
  - `const modelId = form.modelId.trim(); if (!modelId) { setError(t("common.pricingModelIdRequired")); return; }`；
  - 解析 input/output/cacheRead/cacheWrite/multiplier：
    ```ts
    const inputPerM = Number(form.inputCost);
    const outputPerM = Number(form.outputCost);
    const cacheRead = form.cacheReadCost.trim() ? Number(form.cacheReadCost) : 0;
    const cacheWrite = form.cacheWriteCost.trim() ? Number(form.cacheWriteCost) : 0;
    const multiplier = form.costMultiplier.trim() ? Number(form.costMultiplier) : 1.0;
    const valid =
      Number.isFinite(inputPerM) && inputPerM >= 0 &&
      Number.isFinite(outputPerM) && outputPerM >= 0 &&
      Number.isFinite(cacheRead) && cacheRead >= 0 &&
      Number.isFinite(cacheWrite) && cacheWrite >= 0 &&
      Number.isFinite(multiplier) && multiplier > 0;
    if (!valid) { setError(t("common.pricingInvalidCost")); return; }
    ```
  - 提交参数使用上述解析值（缓存/倍率不再 `|| 0`/`|| 1`）。
- zh/en `base.ts` 新增 `pricingModelIdRequired` / `pricingInvalidCost`。

### Task 3：验证与交付

- 运行 `PricingPanel.test.tsx` + 相关 client 测试；`client` typecheck、改动文件 ESLint；提交 `Fixes #834`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 组件测试锁定空 modelId 与非法价格两条校验路径及既有合法提交行为。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `Number('')` 为 0 导致空 input 被当 0 | input/output 用空串检查：`form.inputCost.trim() === ''` 视为非法（Number('')===0）；实现中显式判断空串再 Number |
| 既有测试填了合法 input/output | 保持 manual/isCustom 行为不变 |
| 负数/NaN/Infinity | 统一 finite + 范围校验 |
| 真实用户填 0 价格 | 允许 0（`>=0`），仅空串/非法拒绝 |

## 6. 明确不做

- 不改后端定价 API 校验/数据模型。
- 不改 PricingPanel 其他 UI 结构。
- 不改 #229 pricingSource/isCustom 语义。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #834）
- `PricingPanel.tsx`：`handleSave` 先清空 error；空 modelId 显示 `common.pricingModelIdRequired` 并 return；input/output 必须 finite `>=0`，缓存价（空串视 0）finite `>=0`，倍率 finite `>0`，非法显示 `common.pricingInvalidCost` 并 return；提交使用解析值，不再 `|| 0`/`|| 1` 静默兜底。
- zh/en `base.ts` 新增 `pricingModelIdRequired` / `pricingInvalidCost`。
- 扩展 `PricingPanel.test.tsx`：空 modelId 与负价格两条校验用例（既有 #229 两用例保持通过）。
- 验证：client 定向回归 **7 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error（`PricingPanel` 仅存 1 条既有 hook warning）。
