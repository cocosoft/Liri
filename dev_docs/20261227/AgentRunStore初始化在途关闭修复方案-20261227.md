# AgentRunStore 初始化在途关闭修复方案

- Issue: [#1020](https://github.com/cocosoft/Liri/issues/1020) `[bug][agent] AgentRunStore 初始化在途时 close 不生效，随后泄漏已打开连接且 init 静默成功（P2）`
- 日期：2026-12-27
- 状态：**进行中**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts`
  - `app/tests/tools/AgentTool/agentRunStore.test.ts`

## 1. 目标与根因

doInit 异步打开 DB；close 只在 this.db 非空时关闭，且不失效在途初始化 ⇒ close 时 db 仍 null，随后 doInit 打开连接并成功，句柄泄漏、语义假成功。

**成功标准**：close 递增 generation 并清空 initPromise（db 存在则关闭）；doInit 打开 DB 后发现 generation 变化立即关闭新连接并抛错；init 失败清理连接与缓存以便重试。

## 2. 任务分解

### Task 1（RED）：测试

`agentRunStore.test.ts`：
- 调用 store.init() 后立即 store.close() → pending reject（含 closed 提示）；随后 store.init() 成功并可 startRun/getRun。

### Task 2（GREEN）：实现

- 新增 `private generation = 0;`；
- close(): generation++；若有 db 关闭并置 null；initPromise=null；
- init(): 创建 doInit(generation) 并 catch 清理（仅当 generation 未变）；
- doInit(gen): 打开 DB 后若 gen !== generation，关闭 DB 并 throw Error('AgentRunStore closed during initialization')；否则赋 this.db 继续初始化。

### Task 3：验证

运行 AgentRunStore / 租户清理 / 归因测试、typecheck、ESLint；提交修复（`Fixes #1020`），关闭 issue，回填结果。

## 3. 明确不做

- 不改 AgentRunStore 表结构/落盘逻辑；
- 不改 scoped resource 登记（#962 保持）；
- 不改 DB 打开方式。
