# 设置面板供应商写操作结果处理修复方案

- Issue: [#218](https://github.com/cocosoft/Liri/issues/218) `[bug] 设置面板未处理 modelAdminStore 写操作新的 boolean 返回：失败仍提示保存成功/静默`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/settings/OllamaConfigPanel.tsx`
  - `client/src/components/settings/AIConfigPanel.tsx`
  - `client/src/tests/settingsProviderMutationWiring.test.ts`（新增）

## 1. 目标与根因

Issue #121 将 store 写操作改为返回 `boolean`（失败不抛异常）。`ModelPage` 已检查返回值，但 `OllamaConfigPanel`（update/create/toggle）与 `AIConfigPanel`（toggle）仍假定异常驱动 ⇒ 失败仍走成功提示或静默。

**成功标准**：两面板所有 provider 写操作返回值 `false` 时进入错误路径（记录日志 + 展示错误），成功提示只在返回值 `true` 后执行。

## 2. 实施原则

- 复用各面板既有 `catch`/`setError` 路径：`if (!ok) throw new Error(useModelAdminStore.getState().error ?? t(...))`；
- 不改 store 签名、不改组件 UI 结构。

## 3. 任务分解

### Task 1（TDD）：接线测试先行

- 新增 `client/src/tests/settingsProviderMutationWiring.test.ts`（源码接线锁）：
  - `OllamaConfigPanel.handleSaveConfig`：`const ok = await updateProvider`、`if (!ok)`、`throw` 位于 `setSavedMsg` 之前；
  - `OllamaConfigPanel.handleAutoCreateProvider`：`const ok = await createProvider`、`if (!ok)`、`throw` 位于 `setSavedMsg` 之前；
  - `OllamaConfigPanel.handleToggleActive`：`const ok = await toggleProvider`、`if (!ok)`、`throw`；
  - `AIConfigPanel.handleToggleProvider`：`const ok = await toggleProvider`、`if (!ok)`、`throw`。
- 先运行确认失败（RED）。

### Task 2：实现

- `OllamaConfigPanel.tsx`：三处 await 改为 `const ok = await ...; if (!ok) throw new Error(useModelAdminStore.getState().error ?? t(...))`。
- `AIConfigPanel.tsx`：`handleToggleProvider` 同样检查 `ok`，失败 throw 进入既有 catch。
- `useModelAdminStore` 已在 OllamaConfigPanel 导入；AIConfigPanel 也需确认导入可用（已有 `useModelAdminStore` import）。

### Task 3：验证与交付

- 运行新测试 + 既有模型管理前端测试、`client` typecheck、改动文件 ESLint；提交修复（`Fixes #218`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定四处 await 均消费 boolean 并先于成功提示；`modelAdminStore` 自身 `error` 状态语义不变。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| `store.error` 已被清空导致错误为空 | 使用兜底 i18n 文案（各面板已有对应失败键） |
| 抛错导致 UI 状态未重置 | 既有 `catch` 仅设 error/savedMsg 不设置成功；`finally` 已有 loading 复位 |
| 成功路径行为变化 | `ok === true` 时逻辑与原来一致 |

## 6. 明确不做

- 不改 `modelAdminStore` 的方法签名/返回类型。
- 不改 `ModelPage` 已有错误处理。
- 不改样式/布局。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #218）
- `OllamaConfigPanel.tsx`：`handleSaveConfig` / `handleAutoCreateProvider` / `handleToggleActive` 均检查 store 返回 boolean，`!ok` 抛错进入既有 catch（使用 `useModelAdminStore.getState().error` 或对应失败文案），成功提示仅在 `ok` 后执行。
- `AIConfigPanel.tsx`：`handleToggleProvider` 同样检查 `ok`，失败抛错进入既有 catch 设置错误。
- 新增 `settingsProviderMutationWiring.test.ts` 四处接线测试锁定返回值检查与成功提示顺序。
- 验证：client 模型管理定向回归 **36 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
