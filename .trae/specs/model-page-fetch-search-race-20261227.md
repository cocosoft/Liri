# 模型管理获取模型搜索清空与并发竞态修复方案

- Issue: [#186](https://github.com/cocosoft/Liri/issues/186) `[bug] 模型管理获取可用模型：清空搜索仍带旧关键词，且并发响应可能乱序覆盖最新结果`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/components/views/ModelPage.tsx`
  - `client/src/tests/modelPageFetchSearchWiring.test.ts`（新增）

## 1. 目标与根因

`handleFetchModels` 使用 `options?.search || modelSearchText` / `options?.page || currentPage`：空搜索串为 falsy，清空搜索时会回退到旧闭包的 `modelSearchText`。同时无请求序号/取消保护，快速输入/翻页时旧响应可乱序覆盖新状态与提前清除 loading。

**成功标准**：清空搜索框请求参数为 `search: ""`；过期响应（搜索/翻页/切换 provider 后）不会写入 state、不会 toast、不会清理最新请求的 loading。

## 2. 实施原则

- 只改 `ModelPage.tsx` 的 `handleFetchModels`/`handleSearchChange` 状态处理，复用现有 store/service，不改后端。
- 不新增文件除测试；不引入新依赖。

## 3. 任务分解

### Task 1（TDD）：接线测试先行

- 新增 `client/src/tests/modelPageFetchSearchWiring.test.ts`：
  - `handleFetchModels` 必须使用 `options?.search ?? modelSearchText`（不得使用 `||` 回退）；
  - 存在单调递增请求序号 ref（`useRef`），await 之后/`catch` 内以 `seq !== ...current` 丢弃过期响应，`finally` 仅在最新序号清理 `fetchingModelsId`。
- 先运行确认失败（RED）。

### Task 2：实现

- `ModelPage.tsx`：
  - import `useRef`；新增 `fetchModelsSeqRef = useRef(0)`；
  - `handleFetchModels`：
    - `const seq = ++fetchModelsSeqRef.current;`
    - `const hasSearch = options !== undefined && "search" in options;`
    - `const currentProviderId = hasSearch ? (fetchingProviderId ?? id) : id;`
    - 请求参数 `page: options?.page ?? currentPage`、`search: hasSearch ? (options?.search ?? "") : modelSearchText`；
    - await 后与 catch 中 `if (seq !== fetchModelsSeqRef.current) return;`；
    - 仅最新序号在 finally 中 `setFetchingModelsId(null)`。

### Task 3：验证与交付

- 运行新测试 + 既有模型管理前端测试、client typecheck、改动文件 ESLint；提交修复（`Fixes #186`），关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定空串语义（`??`）与请求序号守卫，防止回归。
- 既有 fetch error wiring 测试继续保证错误 toast 不回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 丢弃过期响应导致 loading 永不清除 | 最新请求始终会走 finally；过期请求不动 loading |
| 旧请求的错误 toast 迟到 | catch 中同样做序号校验后 return |
| 搜索/翻页参数兼容 | 显式 `hasSearch`/`page ??` 保持原非空值行为 |

## 6. 明确不做

- 不引入防抖或 AbortController（本任务只修状态一致性）。
- 不改 `providerService.fetchModels` / 后端分页语义。
- 不改 `FetchedModelList` UI。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #186）
- `ModelPage.tsx`：
  - `handleFetchModels` 请求参数改为 `page: options?.page ?? currentPage`、`search: options?.search ?? modelSearchText`（空搜索串保留，不再回退旧闭包值）；
  - 新增 `fetchModelsSeqRef` 单调序号：每次请求递增，await/catch 后若 `seq !== ref.current` 直接丢弃过期响应/错误，`finally` 仅最新序号清理 `fetchingModelsId`；
  - `currentProviderId` 按是否显式带 `search` 选项判定。
- 新增 `modelPageFetchSearchWiring.test.ts` 锁定 `??` 语义与请求序号守卫。
- 验证：client 模型管理定向回归 **39 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error（`ModelPage` 仅剩 1 条既有 hook warning）。
