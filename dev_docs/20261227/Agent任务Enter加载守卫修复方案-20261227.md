# Agent 任务 Enter 加载守卫修复方案

- Issue: [#651](https://github.com/cocosoft/Liri/issues/651) `[bug][agent] Agent 任务页 Enter 快捷键绕过列表加载中的按钮禁用（P2）`
- 日期：2026-12-27
- 状态：**进行中**
- 关联文件：
  - `client/src/components/views/AgentPage.tsx`
  - `client/src/tests/agentTaskPageState.test.tsx`

## 1. 目标与根因

按钮禁用包含 `isLoading`，但 Enter 的 `onKeyDown` 与 `handleExecute` 只检查 `executing`，加载中可绕过禁用提交任务。

**成功标准**：handleExecute 与按钮 disabled 口径一致（`isLoading` 时拒绝执行）；加载完成后正常提交。

## 2. 任务分解

### Task 1（RED）：测试

`agentTaskPageState.test.tsx`：
- listTasks pending（isLoading=true），输入名称按 Enter → executeTask 未调用；
- resolve 后按 Enter → executeTask 调用一次。

### Task 2（GREEN）：实现

`handleExecute` 入口改为 `if (!name || executing || isLoading) return;`。

### Task 3：验证

运行相关测试、typecheck、ESLint；提交修复（`Fixes #651`），关闭 issue，回填结果。

## 3. 明确不做

- 不改按钮 disabled 条件；
- 不改 executeTask 后端接口；
- 不新增快捷键。
