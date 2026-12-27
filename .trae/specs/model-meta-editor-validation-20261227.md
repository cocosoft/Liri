# ModelMetaEditor 数值校验修复方案

- Issue: [#908](https://github.com/cocosoft/Liri/issues/908) `[bug] ModelMetaEditor 非法数值静默忽略/负价格可提交，非法图片预算会误删既有 override`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/modelAdmin/ModelMetaEditor.tsx`
  - `client/src/i18n/locales/zh/knowledge.ts`
  - `client/src/i18n/locales/en/knowledge.ts`
  - `client/src/components/modelAdmin/__tests__/ModelMetaEditor.test.tsx`

## 1. 目标与根因

`ModelMetaEditor.handleSave` 对非数字/负价格静默忽略或提交、contextWindow/maxOutputTokens 非法值静默忽略；图片预算 `parsePositiveInt` 对非法输入返回 undefined 导致 `imageChanged` 成立并删除既有 override 后保存成功。

**成功标准**：
- contextWindow/maxOutputTokens 非空时必须为正整数，否则显示 `model.invalidInput`、不调用 `modelService.update`/override API、不关闭；
- 价格字段空串按 0，非空必须 finite 且 `>=0`，非法同上；仅值变化时提交价格字段（保持 pricingSource 语义）；
- 图片预算非空必须为正整数，非法时显示错误且不删除/保存 override；
- 合法输入既有保存行为不变；zh/en 新增 `model.invalidInput`。

## 2. 实施原则

- 复用面板已有 error 状态/展示；前端校验先于任何服务调用；
- 不修改后端 API（后续可另案加统一校验）；
- 扩展既有组件测试文件，TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 扩展 `ModelMetaEditor.test.tsx`：
  - 价格 `-1` 保存 ⇒ 显示 `model.invalidInput`、`modelService.update` 未调用、`onClose` 未调用（当前提交负价格，RED）；
  - 价格 `abc` 保存 ⇒ 显示错误、未调用 update/onClose（当前静默保存成功，RED）；
  - 既有图片预算 override 回显后改为 `abc` 保存 ⇒ 显示错误、`deleteModelOverride` 未调用、`modelService.update` 未调用（当前误删 override，RED）；
  - 既有合法保存用例保持通过。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelMetaEditor.tsx` `handleSave` 前置校验：
  - `contextText`/`maxOutText`：非空时 `Number.isInteger(n) && n > 0`，否则 `setError(t("model.invalidInput")); return;`；
  - 四价格字段：空串 → 0，非空 `Number` 必须 finite 且 `>=0`，非法 `setError(...); return;`；仅 `parsed !== original` 记录待提交；
  - `imagePixelBudget`/`imageMaxBytes` 非空时 `parsePositiveInt` 必须有效且 `Number.isInteger(Number(raw))`，否则 `setError(...); return;`；
  - 校验全部通过后再 `setSaving(true)` 并调用 `modelService.update` 与 override 删除/保存（使用预先计算的 pixelBudget/maxBytes）。
- zh/en `knowledge.ts` 新增 `invalidInput` 文案（`model.invalidInput` 命名空间）。

### Task 3：验证与交付

- 运行 `ModelMetaEditor.test.tsx` + `PricingPanel.test.tsx` 等 client 回归；`client` typecheck、改动文件 ESLint；提交 `Fixes #908`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 组件测试锁定负价格、非数字价格、非法图片预算不误删 override 三条失败路径及既有合法保存。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 空 contextWindow/maxOutputTokens | 保持原「未提交/保留旧值」语义（空串跳过），不误报错 |
| 空价格 | 保持按 0 处理并仅在变化时提交（允许清空价格） |
| 图片预算清空 | 空串仍表示清除 override（保留既有交互）；仅非空非法报错 |
| 既有合法用例 | 128000/8192、价格修改等行为不变 |

## 6. 明确不做

- 不改后端 `PUT /v1/models/:id` 校验/存储。
- 不改图片预算 override 存储格式/服务。
- 不改其他元数据字段。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #908）
- `ModelMetaEditor.tsx`：`handleSave` 前置校验 contextWindow/maxOutputTokens（非空须正整数）、四价格字段（空串 0，非空须 finite `>=0`）、图片预算（非空须正整数整数）；非法统一 `setError(t("model.invalidInput"))` 并在任何服务调用前 return；合法时使用预先计算的 pixelBudget/maxBytes 执行 override 删除/保存；保持仅价格变化才提交对应字段。
- zh/en `knowledge.ts` 新增 `model.invalidInput`。
- 扩展 `ModelMetaEditor.test.tsx`：负价格、非数字价格、非法图片预算（-1）三条校验用例替代误删路径；既有合法保存用例保持通过。
- 验证：client 定向回归 **15 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
