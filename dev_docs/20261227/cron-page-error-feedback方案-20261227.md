# CronPage 行内操作错误反馈方案

- Issue: [#1041](https://github.com/cocosoft/Liri/issues/1041) `[bug] CronPage 行内立即执行失败未捕获异常，启停失败静默无提示`
- 日期：2026-12-27
- 关联文件：`client/src/components/views/CronPage.tsx`、`client/src/stores/cronStore.ts`、`client/src/i18n/locales/{zh,en}/settings.ts`、`client/src/tests/cronPage.test.tsx`

## 目标

行内立即执行与启停操作失败时均有错误通知且不产生 unhandled rejection；执行成功有成功通知；`cronStore.toggleTask` 与其他 action 一致向上抛错。

## 方案

### Task 1（TDD）：页面 handler 捕获 + store rethrow

**Files:**
- Modify: `client/src/components/views/CronPage.tsx`
- Modify: `client/src/stores/cronStore.ts`
- Modify: `client/src/i18n/locales/zh/settings.ts`、`en/settings.ts`
- Test: `client/src/tests/cronPage.test.tsx`

**行为：**
- `CronPage` 新增：
  - `handleRunTaskNow(taskId)`：`await runTaskNow(taskId)`；成功 showNotification executeSuccess；catch showNotification `e.message`（fallback executeFailed）。
  - `handleToggleTask(taskId, enabled)`：`await toggleTask(taskId, enabled)`；catch showNotification `e.message`（fallback `cron.toggleFailed`）。
- 行内回调改为 `() => void handleRunTaskNow(task.id)` / `() => void handleToggleTask(task.id, !task.enabled)`。
- `cronStore.toggleTask` catch 中保留 handleClientError/set error 后 **throw e**（与 deleteTask/runTaskNow 一致）。
- 新增 i18n `cron.toggleFailed`（zh: 切换任务状态失败 / en: Failed to toggle task status）。

**Steps:**
- [x] **Step 1: 写失败测试**：`runTaskNow` reject ⇒ 点击 forceRun 显示 "run failed" 且无未处理拒绝；`toggleTask` reject ⇒ 点击 disable 显示 "toggle failed"。
- [x] **Step 2: 验证失败**：当前直接调用未捕获 / 无通知。
- [x] **Step 3: 最小实现**：handler + store rethrow + i18n。
- [x] **Step 4: 验证通过**：CronPage 测试 + 客户端 cron 测试。
- [x] **Step 5: 提交**：修复提交 + 方案提交、推送并关闭 issue。

## 验收标准

- 行内立即执行失败显示错误通知，不再 unhandled rejection；
- 行内启停失败显示错误通知（真实 store 异常向上传递）；
- 成功路径仍显示成功通知（立即执行）；
- 其他调用 toggleTask 的地方（目前仅 CronPage）语义一致；
- i18n zh/en key 同步；
- CronPage 与客户端 cron 测试通过。

## Review Focus

- handler 使用 `void handle...` 避免 React onClick 返回 Promise；
- 错误文案优先 e.message，非 Error 回退 i18n；
- cronStore.toggleTask 仍 set error/handleClientError 后再 throw；
- 不改 batch execute 现有 try/catch；
- 新 key 同时加入 zh/en 文件。
