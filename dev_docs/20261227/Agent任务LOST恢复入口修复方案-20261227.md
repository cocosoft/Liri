# Agent 任务 LOST 恢复入口修复方案

- Issue: [#569](https://github.com/cocosoft/Liri/issues/569) `[feature][agent] Agent 任务页缺少 LOST 任务恢复入口且 recoverTask 返回类型不符（P2）`
- 日期：2026-12-27
- 状态：**进行中**
- 关联文件：
  - `client/src/services/agentService.ts`
  - `client/src/stores/agent/agent-list.slice.ts`
  - `client/src/components/views/AgentPage.tsx`
  - `client/src/i18n/locales/zh/knowledge-agentic.ts`
  - `client/src/i18n/locales/en/knowledge-agentic.ts`
  - `client/src/tests/agentTaskRecover.test.tsx`（新增）

## 1. 目标与根因

后端 #396 已支持持久化 LOST 恢复，但前端无恢复入口，且 `recoverTask` 返回类型声明错误（AgentTask vs `{success,taskId}`）。

**成功标准**：lost 任务显示恢复按钮，点击调用恢复接口并本地更新为 pending；失败提示；其他状态不显示恢复按钮。

## 2. 任务分解

### Task 1（RED）：测试

新增 `agentTaskRecover.test.tsx`：
- lost 任务渲染"恢复"按钮；mock recover 接口 pending，点击两次只调用一次；
- resolve 后任务状态本地更新为 pending、错误清空；
- 完成后可再次调用；
- completed/running 任务不显示恢复按钮。

### Task 2（GREEN）：实现

- `agentService.recoverTask` 返回类型改为 `Promise<{ success: boolean; taskId: string }>`；
- `AgentListSlice` 增加 `recoverTask(id)`：模块级 `recoveringTaskIds` 防重；成功更新该任务 `status:'pending', error: undefined` 并清 error；失败写 error；finally 清理；
- AgentPage 解构 recoverTask，`task.status === "lost"` 渲染恢复按钮（stopPropagation）；
- zh/en 新增 `agent.recoverTask` 文案。

### Task 3：验证

运行 AgentPage/store/service 相关测试、typecheck、ESLint；提交修复（`Fixes #569`），关闭 issue，回填结果。

## 3. 明确不做

- 不改后端恢复语义（仅 LOST→PENDING）；
- 不自动重跑任务；
- 不改删除/取消按钮。
