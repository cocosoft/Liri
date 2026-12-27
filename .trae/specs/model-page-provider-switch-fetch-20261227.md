# 切换供应商获取模型状态重置修复方案

- Issue: [#216](https://github.com/cocosoft/Liri/issues/216) `[bug] 切换供应商获取模型沿用旧搜索词与页码：可能显示 0 个模型且分页入口消失`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/tests/modelPageFetchSearchWiring.test.ts`（追加用例）

## 1. 目标与根因

Provider 卡片「模型」按钮调用 `handleFetchModels(p.id)` 不传 options，`handleFetchModels` 按 `options?.page ?? currentPage` / `options?.search ?? modelSearchText` 取参数 ⇒ 沿用上一个 Provider 的搜索词与页码。`currentPage` 大于新 Provider 页数且 `total<=pageSize` 时，后端返回空 models 且前端不渲染分页控件，用户看到 0 个模型且无翻页入口。

**成功标准**：切换到不同 Provider 获取模型时自动重置搜索框与页码为第 1 页；首次/同一 Provider 再点击保持现有行为（保留当前搜索/页码）。

## 2. 实施原则

- 只改 Provider 卡片「模型」按钮的入口逻辑，复用 `handleFetchModels` 既有参数语义；不改后端/FetchedModelList。
- TDD：接线测试先行。

## 3. 任务分解

### Task 1（TDD）：接线测试先行

- 在 `client/src/tests/modelPageFetchSearchWiring.test.ts` 追加用例：
  - 存在 `handleStartFetchModels = useCallback(`；
  - 其逻辑判断 `fetchingProviderId !== id`（切换 Provider）；
  - 切换时 `setModelSearchText("")`、`setCurrentPage(1)` 并调用 `handleFetchModels(id, { search: "", page: 1 })`；
  - Provider 卡片按钮 `onClick={() => handleStartFetchModels(p.id)}`（替换直接 `handleFetchModels(p.id)`）。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelPage.tsx`：
  - 新增 `handleStartFetchModels = useCallback((id) => {...}, [fetchingProviderId, handleFetchModels])`；
  - 切换 Provider 条件：`fetchingProviderId && fetchingProviderId !== id`；
  - 替换 Provider 卡片「模型」按钮 onClick。

### Task 3：验证与交付

- 运行 `modelPageFetchSearchWiring.test.ts` + 既有模型管理前端测试、`client` typecheck、改动文件 ESLint；提交修复（`Fixes #216`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 接线测试锁定切换 Provider 的搜索/页码重置与按钮接线；既有 #186 搜索清空与并发守卫测试继续通过。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 同一 Provider 再点击丢失当前搜索/页码 | 仅 `fetchingProviderId !== id` 时重置；同 Provider 走原 `handleFetchModels(id)` |
| 旧 Provider 列表短暂残留 | `handleFetchModels` 开头已有 `setFetchedModels(null)`；状态重置与请求同批次 |
| 首次获取（fetchingProviderId=null）被误重置 | 条件要求 `fetchingProviderId` 为真且不同 id |

## 6. 明确不做

- 不改 `FetchedModelList` 分页展示逻辑。
- 不改 `handleFetchModels` 的请求序号/搜索清空语义（#186 已修）。
- 不改后端 `ProviderAPI` / `ModelFetcher`。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #216）
- `ModelPage.tsx` 新增 `handleStartFetchModels(id)`：当 `fetchingProviderId && fetchingProviderId !== id`（切换供应商）时 `setModelSearchText("")`、`setCurrentPage(1)` 并以 `handleFetchModels(id, { search: "", page: 1 })` 拉取；首次/同 Provider 保持原行为。Provider 卡片「模型」按钮改接该方法。
- `modelPageFetchSearchWiring.test.ts` 追加切换 Provider 重置搜索词/页码接线测试。
- 验证：client 模型管理定向回归 **32 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅剩 1 条既有 hook warning）。
