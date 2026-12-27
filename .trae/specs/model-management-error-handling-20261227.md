# 模型管理前端写操作失败反馈修复方案

- Issue: [#121](https://github.com/cocosoft/Liri/issues/121) `[bug] 模型管理前端写操作吞错导致假成功：供应商/模型保存失败仍关弹窗，孤儿重绑失败仍提示成功`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/stores/modelAdminStore.ts`
  - `client/src/components/views/ModelPage.tsx`

## 1. 目标与根因

`modelAdminStore` 的写操作方法在 `catch` 中记录错误并 `set({ error })` 后正常 resolve，调用方无法区分成功/失败；`ModelPage` 因此无条件关闭弹窗、刷新列表或提示成功。

**成功标准**：写操作失败时弹窗保持打开且用户可见错误、不出现成功 toast、不误触发后续刷新；成功路径行为不变；其他调用方（`OllamaConfigPanel` / `AIConfigPanel`）不受破坏。

## 2. 实施原则

- 外科手术式修改；保持 store 既有错误日志与 `error` 状态语义，仅补充布尔结果。
- 不改变后端 API。
- TDD：store 行为测试 + 页面失败分支接线测试先行。

## 3. 任务分解

### Task 1（store）：写操作返回成功布尔值

- 测试：新增 `client/src/stores/__tests__/modelAdminStore.test.ts`
  - `createProvider` / `updateProvider` / `createModel` / `rebindModel` / `toggleProvider` 成功返回 `true` 且状态刷新；
  - 失败返回 `false`、设置 `error`、`savingId` 复位，不抛异常。
- 实现 `modelAdminStore.ts`：
  - 接口中五个方法返回 `Promise<boolean>`；
  - 成功路径 `return true`，catch 路径 `return false`。

### Task 2（页面）：失败不关闭弹窗/不假成功

- 测试：新增 `client/src/tests/modelPageFailureHandlingWiring.test.ts`（源码接线锁）
  - `handleSave` 判断返回结果，失败 `return` 且不关闭弹窗，并展示错误 toast；
  - `handleAddModel` 判断返回结果，失败 `return` 且不关闭添加弹窗，并展示错误 toast；
  - `handleRebindOrphan` 判断返回结果，失败 `return` 且不弹成功 toast；
  - `handleToggleProvider` 仅成功时刷新。
- 实现 `ModelPage.tsx`：
  - `handleSave`：`const ok = editingId ? await store.updateProvider(...) : await store.createProvider(...)`；`!ok` 时 `toastError(new Error(useModelAdminStore.getState().error ?? t("settings.modelUnknownError")))` 并 return；成功后才刷新/关闭；
  - `handleAddModel`：创建返回 false 时 toast 错误并 return；成功后才关闭弹窗/刷新/探测；
  - `handleRebindOrphan`：返回 false 时 return（不刷新不 toast 成功）；
  - `handleToggleProvider`：返回 false 时 return。

### Task 3：验证与交付

- 运行 `client` 定向测试、`client` typecheck、改动文件 ESLint；如可行运行 app 相关回归。
- 提交修复（`Fixes #121`），关闭 Issue，回填实施结果。

## 4. 质量保证

- store 单测覆盖成功/失败两条路径，防止吞错回流。
- 页面接线测试锁定失败分支顺序，防止再次无条件关闭弹窗/提示成功。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 其他面板调用 store 方法依赖 `Promise<void>` | `Promise<boolean>` 可被忽略（await 不取返回值）兼容；调用点均无类型断言 |
| 错误 toast 与页面错误条重复 | 弹窗覆盖页面时 toast 确保可见；页面错误条仍在 |
| 成功路径刷新顺序变化 | 成功分支保持原有刷新/关闭/探测顺序 |

## 6. 明确不做

- 不改 `deleteProvider` 返回结构（失败无成功提示，现有行为可接受）。
- 不改后端错误文案与状态码。
- 不改 ProviderEditorModal 表单字段/校验逻辑。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #121）
- `modelAdminStore.ts`：`createProvider` / `updateProvider` / `createModel` / `rebindModel` / `toggleProvider` 返回 `Promise<boolean>`；保留原错误日志与 `error` 状态，失败返回 `false` 且 `savingId` 复位。
- `ModelPage.tsx`：
  - `handleSave` 仅成功时刷新列表并关闭供应商弹窗；失败 toast 错误并保留弹窗内容；
  - `handleAddModel` 仅创建成功时关闭弹窗/刷新/探测；失败 toast 错误并保留表单；
  - `handleRebindOrphan` 仅重绑成功时刷新并 toast 成功；
  - `handleToggleProvider` 仅启停成功时刷新模型/孤儿列表。
- 验证：
  - 前端定向测试（`modelAdminStore.test.ts` 9 + `modelPageFailureHandlingWiring.test.ts` 4 + `modelPageRefreshWiring.test.ts` 6）→ **19 pass / 0 fail**；
  - `client` typecheck 通过、`app` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅剩 1 条既有 hook warning）。
