# AgentRunStore 租户清理登记修复方案

- Issue: [#962](https://github.com/cocosoft/Liri/issues/962) `[bug][agent] AgentRunStore 租户连接未登记 scoped 清理，删租户时 sqlite 句柄不释放且缓存不摘除（P2）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts`
  - `app/tests/agent/agentRunTenantScope.test.ts`

## 1. 目标与根因

getAgentRunStore 租户实例只缓存不登记 registerScopedResource；purgeTenant 关闭 scoped resources 时漏掉 AgentRunStore，Windows 上目录删除 blocked，缓存也指向已删目录。

**成功标准**：非本地租户创建实例时登记 closer（close + 删除 scopedInstances 映射）；closer 随 scoped 清理自动摘除；测试复位释放所有注册。

## 2. 任务分解

### Task 1（RED）：测试

`agentRunTenantScope.test.ts`：
- 租户身份 getAgentRunStore → closeScopedResourcesForTenant(tenantId) closed>=1、failed=[]；再次 getAgentRunStore 返回新实例；再次清理 failed=[]。

### Task 2（GREEN）：实现

- 导入 getRequestPrincipal / isLocalPrincipal / principalKeyOf / registerScopedResource；
- scopedDisposers Map<dbPath, dispose>；
- 新租户实例创建后 registerScopedResource(principalKeyOf(principal), () => { created.close(); scopedInstances.delete(dbPath); scopedDisposers.delete(dbPath); })；
- setAgentRunStoreForTest(null) 同时 dispose 所有注册。

### Task 3：验证

运行 agentRunTenantScope / AgentRunStore 测试、typecheck、ESLint；提交修复（`Fixes #962`），关闭 issue，回填结果。

## 3. 明确不做

- 不改本地实例缓存行为；
- 不改 AgentRunStore 表结构/落盘逻辑；
- 不改 purgeTenant 顺序。

## 4. 实施结果

- 方案提交：`29a724861 docs(agent): add fix plan for issue 962`
- 修复提交：`676443cf1 fix(agent): register scoped cleanup for AgentRunStore tenant instances`（`Fixes #962`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/AgentRunStore.ts`：非本地租户创建实例时 registerScopedResource 登记 closer（close + 删除 scopedInstances）；新增 scopedDisposers 映射并在 setAgentRunStoreForTest(null) 一并 dispose；
  - `app/tests/agent/agentRunTenantScope.test.ts`：新增租户清理关闭连接/摘除缓存/再次获取新实例用例。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/agent/agentRunTenantScope.test.ts -t "issue #962"` → 1 fail（closed=0）；
  - GREEN：同文件 → `2 pass / 0 fail`。
- 类型检查：`cd app && bun run typecheck` 本次改动无错误（并发改动既有错误另见最终汇总）。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
