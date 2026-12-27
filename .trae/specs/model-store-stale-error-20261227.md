# modelStore 旧错误清理修复方案

- Issue: [#1061](https://github.com/cocosoft/Liri/issues/1061) `[bug] modelStore toggle/delete 成功或重试不清除旧 error，错误横幅残留`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/stores/modelStore.ts`
  - `client/src/stores/__tests__/modelStore.test.ts`

## 1. 目标与根因

#1004 已渲染 `modelStore.error` 横幅；但 `toggleModel`/`deleteModel` 开始/成功均不清 `error`，失败重试成功后旧错误横幅残留，且与 `loadModels`/`updateModel`/`modelAdminStore` 口径不一致。

**成功标准**：
- `toggleModel`/`deleteModel` 开始时清 `error`，成功 set 同时 `error: null`；
- 失败路径仍设置 `error` 并 rethrow（保持契约）；
- 单测锁定成功清错与失败保留错误。

## 2. 实施原则

- 最小改动 store；不改 service/UI；
- TDD 先行。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 扩展 `client/src/stores/__tests__/modelStore.test.ts`：
  - 预置 `error: 'old error'`，`modelService.toggle` resolve ⇒ `error === null` 且模型 enabled 更新（当前为 `'old error'`，RED）；
  - 预置 `error: 'old error'`，`modelService.remove` resolve ⇒ `error === null` 且模型移除（当前残留，RED）；
  - `toggle` reject ⇒ `error === 'toggle failed'` 且 rethrow（回归）。
- 先运行确认失败（RED）。

### Task 2：实现

- `modelStore.ts`：
  - `toggleModel` 开头 `set({ error: null });`，成功 `set((state) => ({ models: ..., error: null }))`；
  - `deleteModel` 开头 `set({ error: null });`，成功 `set((state) => ({ models: ..., error: null }))`。

### Task 3：验证与交付

- 运行 `modelStore.test.ts` + `modelPageMutationErrorWiring`/`modelSwitcherSwitchFailureWiring`/`modelSwitcherEnabledFilter`/`PricingPanel.test.tsx`；`client` typecheck、改动文件 ESLint；提交 `Fixes #1061`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 单测覆盖 toggle/delete 成功清错与失败 set error；既有接线测试回归。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| 并发操作：一个开始清错、另一个失败写错 | 最后写入者生效；成功 set 仅清自己完成时状态，不掩盖之后失败（与既有 store 一致） |
| 失败路径契约 | 保留 catch set error + throw |
| 组件依赖 error 语义 | 仍为 string|null，不变 |

## 6. 明确不做

- 不改 modelService/api。
- 不改 modelPage 错误横幅（#1004 已完成）。
- 不改 modelAdminStore。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #1061）
- `modelStore.ts`：`toggleModel`/`deleteModel` 开始 `set({ error: null })`，成功 set 同时写入 `error: null`；失败路径保留设置 error + rethrow。
- 扩展 `modelStore.test.ts`：toggle 重试成功清错、delete 成功清错、toggle 失败保留错误并抛出三条用例。
- 验证：client 定向回归 **13 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
