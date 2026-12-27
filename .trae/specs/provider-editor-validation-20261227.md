# Provider 编辑弹窗必填校验修复方案

- Issue: [#1182](https://github.com/cocosoft/Liri/issues/1182) `[bug] ProviderEditorModal 空名称静默无提示且未校验必填 Base URL`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/modelAdmin/ProviderEditorModal.tsx`
  - `client/src/i18n/locales/zh/knowledge.ts`
  - `client/src/i18n/locales/en/knowledge.ts`
  - `client/src/components/modelAdmin/__tests__/ProviderEditorModal.test.tsx`（新增）

## 1. 目标与根因

`ProviderEditorModal.handleSave` 对空 name 静默 return 无提示；Schema 标记必填的 baseUrl 完全未校验，可提交空 baseUrl。

**成功标准**：
- 空/空白 name 点击保存 ⇒ `toastWarning(t("model.providerNameRequired"))`，不调用 onSave；
- 空/空白 baseUrl ⇒ `toastWarning(t("model.providerBaseUrlRequired"))`，不调用 onSave；
- 名称与 Base URL 均有效 ⇒ 调用 onSave（保持 clearApiKey 逻辑）；
- zh/en 新增 `model.providerNameRequired` / `model.providerBaseUrlRequired`。

## 2. 实施原则

- 复用 toastWarning（与 AddModelModal 一致）；仅在表单层加校验，不改后端；
- 组件测试 TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/components/modelAdmin/__tests__/ProviderEditorModal.test.tsx`：
  - mock react-i18next（t 返回 key）与 `../../../stores/toastStore`（toastWarning vi.fn）；
  - 渲染 `<ProviderEditorModal provider={null} isSaving={false} isDark={false} onSave={onSave} onClose={vi.fn()} />`；
  - 用例 1：空名称点击 `common.save` ⇒ toastWarning 调用 `model.providerNameRequired`、onSave 未调用（当前静默无 toast，RED）；
  - 用例 2：填名称、baseUrl 留空点击保存 ⇒ toastWarning 调用 `model.providerBaseUrlRequired`、onSave 未调用（当前直接 onSave，RED）；
  - 用例 3：名称+baseUrl 均填 ⇒ onSave 调用一次且 payload 含输入值。
- 先运行确认失败（RED）。

### Task 2：实现

- `ProviderEditorModal.tsx`：import `toastWarning`；`handleSave` 校验 name/baseUrl trim 非空，失败 `toastWarning(t(...))` return；通过后 onSave。
- zh/en `knowledge.ts` 的 `model.` 命名空间新增两条文案。

### Task 3：验证与交付

- 运行新测试 + `PricingPanel.test.tsx`、`modelStore.test.ts`、`modelPageMutationErrorWiring`、`modelSwitcher*`；`client` typecheck、改动文件 ESLint；提交 `Fixes #1182`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 组件测试覆盖两个必填校验与成功提交；i18n key 覆盖回归由既有 i18nKeyCoverage 保障。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 本地供应商是否需要 baseUrl | Schema 已标记 required；空 baseUrl 无法拉取模型/请求；统一要求 |
| 现有预设填充 | 预设含 baseUrl，校验通过不受影响 |
| API key 清空语义 | 保持 clearApiKey ? null : formData.apiKey 不变 |
| 前端只校验 trim | 不修改提交值（保持原行为），必填空白被拦截 |

## 6. 明确不做

- 不改 ProviderManager/ProviderAPI 后端校验（后续可另案）。
- 不校验 baseUrl URL 格式。
- 不改 SchemaFormField/ProviderFormSchema。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1182）
- `ProviderEditorModal.tsx`：`handleSave` 校验 name/baseUrl trim 非空，失败分别 `toastWarning(t("model.providerNameRequired"))` / `toastWarning(t("model.providerBaseUrlRequired"))` 并 return；通过后保持 clearApiKey 语义调用 onSave。
- zh/en `knowledge.ts` 新增 `model.providerNameRequired` / `model.providerBaseUrlRequired`。
- 新增 `ProviderEditorModal.test.tsx` 覆盖空名称、空 Base URL 提示与合法提交。
- 验证：client 定向回归 **16 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
