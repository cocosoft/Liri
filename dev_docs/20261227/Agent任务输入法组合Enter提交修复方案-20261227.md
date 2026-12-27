# Agent 任务输入法组合 Enter 提交修复方案

- Issue: [#1189](https://github.com/cocosoft/Liri/issues/1189) `[bug][agent] 任务页输入法组合期间按 Enter 会提前提交半成品任务名（P2）`
- 日期：2026-12-27
- 状态：**进行中**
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
