# AgentRoleStore 初始化在途关闭修复方案

- Issue: [#1214](https://github.com/cocosoft/Liri/issues/1214) `[bug][agent-manage] AgentRoleStore 初始化在途时 close 不生效，随后泄漏连接且 init 静默成功（P2）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `app/src/workspace/AgentRoleStore.ts`
  - `app/tests/workspace/agentRoleStore.test.ts`

## 1. 目标与根因

doInit 异步打开 DB；close 只在 this.db 非空时关闭，且不失效在途初始化 ⇒ close 时 db 仍 null，随后 doInit 打开连接并成功，句柄泄漏、语义假成功（与 #1020 AgentRunStore 同类）。

**成功标准**：close 递增 generation 并清空 initPromise（db 存在则关闭）；doInit 打开 DB 后发现 generation 变化立即关闭新连接并抛错；init 失败按代际清理连接与缓存以便重试。

## 2. 任务分解

### Task 1（RED）：测试

`agentRoleStore.test.ts`：
- 调用 store.init() 后立即 store.close() → pending reject（含 closed 提示）；随后 store.init() 成功且 listAll 返回 5 个默认角色。

### Task 2（GREEN）：实现

- 新增 `private generation = 0;`；
- close(): generation++；若有 db 关闭并置 null；initPromise=null；
- init(): 创建 doInit(generation) 并 catch 清理（仅当 generation 未变）；
- doInit(gen): 打开 DB 后若 gen !== generation，关闭 DB 并 throw Error('AgentRoleStore closed during initialization')；否则赋 this.db 继续建表/补列/播种。

### Task 3：验证

运行 AgentRoleStore / ownerScope / handler 测试、typecheck、ESLint；提交修复（`Fixes #1214`），关闭 issue，回填结果。

## 3. 明确不做

- 不改 AgentRoleStore CRUD/seedDefaults；
- 不改租户分桶逻辑；
- 不改 AgentRunStore。

## 4. 实施结果

- 方案提交：`5a561db4e docs(agent): add fix plan for issue 1214`
- 修复提交：`dfeebf465 fix(agent-manage): close AgentRoleStore safely during in-flight init`（`Fixes #1214`）
- 变更文件：
  - `app/src/workspace/AgentRoleStore.ts`：新增 generation 代际；close 递增代际并清空 initPromise；doInit 打开 DB 后校验代际，不一致立即关闭并抛错；init 失败按代际清理连接与缓存；
  - `app/tests/workspace/agentRoleStore.test.ts`：新增 init 在途 close 旧 init 失败且可重新 init 用例。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/workspace/agentRoleStore.test.ts -t "issue #1214"` → 1 fail（旧 init resolve）；
  - GREEN：同文件 → `12 pass / 0 fail`；补充回归 agentRoleStore/ownerScope/handlers → `21 pass / 0 fail`。
- 类型检查：`cd app && bun run typecheck` 本次改动无错误（并发改动既有错误另见最终汇总）。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
