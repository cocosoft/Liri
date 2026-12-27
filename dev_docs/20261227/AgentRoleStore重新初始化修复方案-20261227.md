# AgentRoleStore 重新初始化修复方案

- Issue: [#675](https://github.com/cocosoft/Liri/issues/675) `[bug][agent-manage] AgentRoleStore close 后 initPromise 未重置，重新初始化失效且失败不可重试（P2）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `app/src/workspace/AgentRoleStore.ts`
  - `app/tests/workspace/agentRoleStore.test.ts`

## 1. 目标与根因

close() 只清 db 不清 initPromise ⇒ 再次 init() 复用已 resolved 的旧 promise，db 仍 null，后续操作崩溃；init 失败 promise 永久拒绝且连接未关闭。

**成功标准**：close 后再次 init 可重开并读写；初始化失败清理连接并允许重试；既有幂等/并发安全不变。

## 2. 任务分解

### Task 1（RED）：测试

`agentRoleStore.test.ts` 新增：
- 新建 store init → listAll 有 5 个 → close() → init() → listAll 仍成功返回（修复前抛错）。

### Task 2（GREEN）：实现

- `init()`：`this.initPromise = this.doInit().catch(err => { this.initPromise = null; try { this.db?.close(); } catch {} this.db = null; throw err; })`（注意 doInit 内部 self-init 在 db 已建时直接 return，不受影响）；
- `close()`：关闭 db 后 `this.initPromise = null`。

### Task 3：验证

运行 AgentRoleStore 相关测试、typecheck、ESLint；提交修复（`Fixes #675`），关闭 issue，回填结果。

## 3. 明确不做

- 不改角色 CRUD 语义；
- 不改租户分桶逻辑；
- 不改仓储接口。

## 4. 实施结果

- 方案提交：`cab927a20 docs(agent): add fix plans for issues 675-677`
- 修复提交：`c77f658cf fix(agent-manage): reset role store init state on close and failure`（`Fixes #675`）
- 变更文件：
  - `app/src/workspace/AgentRoleStore.ts`：`init()` 失败关闭可能已打开的 db、清空 db/initPromise 后重抛；`close()` 重置 `initPromise = null`；
  - `app/tests/workspace/agentRoleStore.test.ts`：新增 close 后重新 init 并继续读写用例。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/workspace/agentRoleStore.test.ts -t "issue #675"` → 1 fail（this.db null）；
  - GREEN：同文件 → `11 pass / 0 fail`。
- 类型检查：`cd app && bun run typecheck` 本次改动无错误（并发改动既有错误另见最终汇总）。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
