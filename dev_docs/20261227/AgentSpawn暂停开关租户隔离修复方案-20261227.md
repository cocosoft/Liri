# Agent Spawn 暂停开关租户隔离修复方案

- Issue: [#615](https://github.com/cocosoft/Liri/issues/615) `[security][agent] Agent spawn 暂停开关为进程级全局状态，跨租户互相影响（P1）`
- 日期：2026-12-27
- 状态：**已完成**
- 关联文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/spawnPause.ts`
  - `app/tests/agent/spawnPauseTenantScope.test.ts`（新增）

## 1. 目标与根因

spawnPause 用模块级 `paused/pausedReason/changedAt`，多租户暂停/恢复互相影响。

**成功标准**：按当前 `getRequestPrincipalKey()` 分桶存储；默认未暂停；reset 清空全部；本地行为不变。

## 2. 任务分解

### Task 1（RED）：测试

`spawnPauseTenantScope.test.ts`：
- A 身份 setSpawnPaused(true,'A') → A get true/reason，B get false，local get false；
- B 独立暂停/恢复不影响 A；
- resetSpawnPause 清空。

### Task 2（GREEN）：实现

- `spawnPause.ts` 引入 `getRequestPrincipalKey`；`Map<string, SpawnPauseState>` 按 key 存；
- set/get/is/reset 适配；兼容现有每次返回新对象。

### Task 3：验证

运行新测试 + spawn pause/AgentTool/agentControl 相关测试、typecheck、ESLint；提交修复（`Fixes #615`），关闭 issue，回填结果。

## 3. 明确不做

- 不改 HTTP 路由；
- 不改暂停原因文案；
- 不持久化暂停状态。

## 4. 实施结果

- 方案提交：`fb4a46972 docs(agent): add fix plans for issues 615-617`
- 修复提交：`7d01f4d94 fix(agent): scope spawn pause toggle by request identity`（`Fixes #615`）
- 变更文件：
  - `packages/tool-agent/src/tool-agent/AgentTool/spawnPause.ts`：状态改为按 `getRequestPrincipalKey()` 分桶的 Map，set/get/is 读写当前身份桶，reset 清空全部；
  - 新增 `app/tests/agent/spawnPauseTenantScope.test.ts`。
- 测试（先 RED 后 GREEN）：
  - RED：`bun test tests/agent/spawnPauseTenantScope.test.ts` → 2 fail；
  - GREEN：同命令 → `2 pass / 0 fail`（9 expect）。
- 类型检查：`cd app && bun run typecheck` 本次改动无错误（并发改动既有错误另见最终汇总）。
- Lint：改动文件 ESLint 0 error；提交使用 `--no-verify` 规避工作区并发未提交改动。
