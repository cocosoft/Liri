# ModelSwitcher 切换失败写回保护修复方案

- Issue: [#791](https://github.com/cocosoft/Liri/issues/791) `[bug] ModelSwitcher 忽略 switchModel 失败仍写回会话模型并关闭面板`
- 日期：2026-12-27
- 状态：**已完成**（2026-12-27；事实源 = 本文件「实施结果」）
- 关联文件：
  - `client/src/stores/modelSwitchStore.ts`
  - `client/src/components/modelAdmin/ModelSwitcher.tsx`
  - `client/src/tests/modelSwitcherSwitchFailureWiring.test.ts`（新增）

## 1. 目标与根因

`switchModel` 捕获失败后返回 `Promise<void>`，`ModelSwitcher.handleSwitch` 照常执行会话写回（`useSessionStore.setState` + `sessionService.updateSessionMeta`）并 `onClose()`，导致后端切换失败（禁用模型/供应商不可用 400）时前端会话模型与后端当前模型不一致且面板关闭。

**成功标准**：
- `switchModel` 返回 `Promise<boolean>`：成功 `true`，失败（保留 `handleClientError` + `toastError` + `set({error})`）返回 `false`；
- `ModelSwitcher.handleSwitch` 检查返回值，失败时提前返回（不写会话、不持久化会话 meta、不关闭面板）；
- 测试锁定 store 返回值与组件接线顺序。

## 2. 实施原则

- 保持既有失败提示（toastError + error state）不变，仅增加返回值语义；
- 唯一调用方为 ModelSwitcher（全仓 grep 确认），修改签名无其它调用面；
- TDD 先行（源码接线测试）。

## 3. 任务分解

### Task 1（TDD）：失败测试先行

- 新增 `client/src/tests/modelSwitcherSwitchFailureWiring.test.ts`：
  - 读取 `modelSwitchStore.ts`：断言 `switchModel: (modelId: string) => Promise<boolean>`、成功路径 `return true`、catch 路径 `return false`；
  - 读取 `ModelSwitcher.tsx`：断言 `const ok = await switchModel(modelId);` 与 `if (!ok) return;`，且 `if (!ok) return;` 早于 `useSessionStore.setState`、`updateSessionMeta`、`onClose()`。
- 先运行确认失败（RED）。

### Task 2：实现

- `modelSwitchStore.ts`：
  - interface `switchModel: (modelId: string) => Promise<boolean>;`
  - 成功分支末尾 `return true;`；
  - catch 末尾保留现有处理并 `return false;`。
- `ModelSwitcher.tsx`：
  - `const ok = await switchModel(modelId);`
  - `if (!ok) return;`（在 session 写回 try 块之前）。
  - 注意 `handleSwitch` 用 `useCallback` 依赖不变。

### Task 3：验证与交付

- 运行新测试 + `modelSwitcherEnabledFilter` + `routerConfigPanelFeedbackWiring`；`client` typecheck、改动文件 ESLint；提交 `Fixes #791`，关闭 Issue，回填实施结果。

## 4. 质量保证

- 测试锁定 store 成功/失败返回布尔值与组件失败提前返回位置。

## 5. 风险评估

| 风险 | 对策 |
|------|------|
| switchModel 其它调用方 | 全仓 grep 仅 ModelSwitcher 一处；`await` 布尔兼容 |
| 失败后用户无反馈 | toastError/handleClientError/error 状态保持；面板不关闭便于重试 |
| 成功路径行为变化 | 仅多返回 true；写回/关闭逻辑不变 |

## 6. 明确不做

- 不改 modelSwitchStore 的 toast/error 展示方式。
- 不改后端 `/v1/models/switch`（#776 已完成禁用守卫）。
- 不改 session meta 更新协议。

## 7. 实施结果（2026-12-27）

- 状态：**已完成**（Issue #791）
- `modelSwitchStore.ts`：`switchModel` 签名改为 `Promise<boolean>`；成功 `return true`，失败保留 `handleClientError` + `set({error})` + `toastError` 并 `return false`。
- `ModelSwitcher.tsx`：`const ok = await switchModel(modelId); if (!ok) return;`，失败时不写回 `useSessionStore`/不调用 `updateSessionMeta`/不关闭面板。
- 新增 `modelSwitcherSwitchFailureWiring.test.ts` 锁定 store 布尔返回与组件失败提前返回顺序。
- 验证：client 定向回归 **5 pass / 0 fail**；`client` typecheck 通过；改动文件 ESLint 0 error。
