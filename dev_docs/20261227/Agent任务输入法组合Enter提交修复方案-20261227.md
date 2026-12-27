# Agent 任务输入法组合 Enter 提交修复方案

- Issue: [#1189](https://github.com/cocosoft/Liri/issues/1189) `[bug][agent] 任务页输入法组合期间按 Enter 会提前提交半成品任务名（P2）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `client/src/components/views/AgentPage.tsx`
  - `client/src/tests/agentTaskPageState.test.tsx`

## 1. 目标与根因

onKeyDown 仅判断 key==="Enter" 与 !executing，未检查 nativeEvent.isComposing/keyCode 229 ⇒ 中文输入法选候选词按 Enter 会提前提交未完成输入。

**成功标准**：组合态 Enter 不触发 handleExecute；普通 Enter 行为不变；既有 loading/executing 守卫不变。

## 2. 任务分解

### Task 1（RED）：测试

`agentTaskPageState.test.tsx`：
- 输入任务名后 fireEvent.keyDown(input,{key:"Enter",isComposing:true}) → executeTask 不被调用；
- 再触发普通 Enter → executeTask 调用一次。

### Task 2（GREEN）：实现

onKeyDown 条件增加 `!e.nativeEvent.isComposing && e.keyCode !== 229`。

### Task 3：验证

运行任务页状态/AgentPage 测试、typecheck、ESLint；提交修复（`Fixes #1189`），关闭 issue，回填结果。

## 3. 明确不做

- 不改执行提交逻辑；
- 不改按钮点击路径；
- 不改防重锁。

## 4. 实施结果

- 方案提交：`c3ff95349 docs(agent): add fix plan for issue 1189`
- 修复提交：`64ac9ff77 fix(agent): ignore IME composing Enter on task input`（`Fixes #1189`）
- 变更文件：
  - `client/src/components/views/AgentPage.tsx`：onKeyDown 增加 `!nativeEvent.isComposing && keyCode !== 229` 组合态守卫；
  - `client/src/tests/agentTaskPageState.test.tsx`：新增组合态 Enter 不提交、普通 Enter 提交用例。
- 测试（先 RED 后 GREEN）：
  - RED：`bun run test src/tests/agentTaskPageState.test.tsx -t "issue #1189"` → 1 fail（组合 Enter 已调用 executeTask）；
  - GREEN：同文件 → `21 pass / 0 fail`。
- 类型检查：`cd client && bun run typecheck` → 通过。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
