# ModelPage 模型操作错误反馈修复方案

- Issue: [#1004](https://github.com/cocosoft/Liri/issues/1004) `[bug] ModelPage 模型启停/删除/行内编辑失败静默无提示（modelStore.error 从未渲染）`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/tests/modelPageMutationErrorWiring.test.ts`（新增）

## 1. 目标与根因

`useModelStore` 写入 `error` 但 `ModelPage` 未解构/渲染 `modelStore.error`，且模型启停/删除/行内编辑 catch 静默吞错，失败无任何可见反馈。

**成功标准**：
- `ModelPage` 解构 `error: modelError, clearError: clearModelError` 并渲染 `modelError` 错误横幅（可关闭，调用 clearModelError）；
- 行内编辑保存、启停、删除失败均调用 `toastError(e)`；
- 与页面其它操作错误反馈一致；既有 store 行为不变。

## 2. 实施原则

- 复用已有 `toastError` 与错误横幅样式；不修改 `modelStore` 逻辑；
- 源码接线测试锁定关键行为（既有 UI 修复测试模式）；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/tests/modelPageMutationErrorWiring.test.ts`：
  - 源码包含 `error: modelError`、`clearError: clearModelError`、`{modelError && (`、`onClick={clearModelError}`（当前缺失，RED）；
  - `handleSaveEditModel` 块包含 `toastError(`；
  - `await toggleModel(model.id);` 后 300 字符包含 `toastError(`；
  - `deleteModel(model.id).catch(` 后 200 字符包含 `toastError(`（当前为空 catch，RED）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelPage.tsx`：
  - `useModelStore()` 解构增加 `error: modelError, clearError: clearModelError`；
  - 现有 `store.error` 横幅后新增 `modelError` 横幅（同样式 + 关闭按钮 `onClick={clearModelError}`）；
  - `handleSaveEditModel` catch 改为 `(e) => toastError(e)`；
  - 启停 catch 改为 `catch (e) { toastError(e); }`；
  - 删除调用改为 `deleteModel(model.id).catch((e) => { toastError(e); });`。

### Task 3：验证与交付

- 运行新测试 + `modelStore.test.ts` + `modelSwitcherSwitchFailureWiring`/`modelSwitcherEnabledFilter` + `PricingPanel.test.tsx`；`client` typecheck、改动文件 ESLint；提交 `Fixes #1004`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定解构/横幅/三处 toast；既有 store 测试回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| store.error 与 modelError 同时存在 | 两者分别渲染各自关闭按钮，互不清空对方 |
| 重复提示（横幅 + toast） | 可接受：横幅持久可查，toast 即时反馈；与页面其它操作一致 |
| 删除按钮异步 | `.catch` 内 toastError，事件处理器无需 await |
| 既有测试 | 仅改错误 catch 与展示，不改变成功路径 |

## 6. 明确不做

- 不改 `modelStore` 的错误写入/清除逻辑。
- 不改模型列表/按钮布局与 i18n 文案。
- 不改其他页面错误处理。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1004）
- `ModelPage.tsx`：`useModelStore()` 解构 `error: modelError` / `clearError: clearModelError`，在 `store.error` 横幅后渲染等价 `modelError` 横幅（关闭调用 `clearModelError`）；`handleSaveEditModel`、启停按钮 catch 改为 `toastError(e)`；删除调用 `.catch((e) => toastError(e))`。
- 新增 `modelPageMutationErrorWiring.test.ts` 锁定解构/横幅/三处 toast 接线。
- 验证：client 定向回归 **10 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅存 1 条既有 useEffect 依赖 warning）。
