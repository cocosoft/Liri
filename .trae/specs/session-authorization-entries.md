# 工具授权入口与审批口径（三入口单一判定）

> 状态：已落地（2026-12-13）。本文只写**不变量与判定点**，实现细节以代码为准。
> 相关缺陷与真机读数：`dev_docs/error_repairs/预存错误与待处理问题.md`（2026-12-13 权限条目 + 附一/二/三）。

---

## 0 一句话

会话级审批模式**只有一个判定点** —— `@openliri/infra/permission#resolveSessionApprovalMode`；
审批边界必须与**实际写盘/执行基准同源**。任一入口不得自行复制这套判定。

---

## 1 三条入口对照

| 入口 | 授权调用点 | `approvalMode` 来源 | 工作区边界 | 执行 cwd |
|---|---|---|---|---|
| 聊天主链 | `app/src/chat/services/permissionGate.ts` | `getSessionApprovalMode`（委托 infra 单一判定） | 声明工作区优先；缺失时回落**本次执行 cwd**（`params.executionCwd`） | `resolveToolCwd(...)` |
| HTTP 直调（`POST /v1/tools/:name/execute`） | `app/src/runtime/api/sessionAgentOps.ts`（`CoreAPIImpl.executeTool`） | 同左（`resolveSessionApprovalMode(metadata/type)`） | 声明工作区优先；缺失时回落**裸会话基准** `resolveBareSessionWorkspace(sessionId)` | 与边界同值，写入 `options.cwd` |
| LRO / PDCA 步骤 | `app/src/tasks/lro/toolAuthorization.ts` | `TaskSessionPolicyPort.resolveApprovalMode`（未实现 ⇒ 回落 `capture().approvalMode` 声明值） | 任务工作区优先，其次会话根 | 由任务/步骤决定 |

**共同点**：三处都只调用 `authorizeToolCall`（唯一授权入口），不各自实现 allow/ask 判定。

---

## 2 审批模式口径（单一判定）

优先级（`resolveSessionApprovalMode`）：

1. `metadata.approvalMode` 显式声明（`ask` / `auto-local`）—— 脏值忽略；
2. 本地桌面会话（`session.type === 'local'` 或 `metadata.sessionType === 'local'`）缺省 `auto-local`；
3. 其余（渠道 / 无人值守 / 未知）⇒ `ask`；
4. 总闸 `FEATURE_SESSION_AUTO_LOCAL=false` ⇒ 全部 `ask`。

**`auto-local` 的放行范围**只到 `write` 风险档且路径参数全部在边界内；
`shell` / `external` / `undeclared` 永远人工（`PermissionChecker` 风险默认档）。

---

## 3 边界与写盘同源（不变量）

- **边界必须覆盖实际写盘/执行基准**：否则会出现「边界判在 A、实际写进 B」
  （2026-12-13 真机：HTTP 入口边界是会话工作区、相对路径却落到 `~/.pyapp/output`）。
- **裸会话基准只有一个来源**：`@openliri/infra/environment#resolveBareSessionWorkspace`
  （开发版 = `resolveProjectRoot()`；编译版 = `resolveSessionWorkspaceDir(sessionId)`）。
  聊天提示词、工具 cwd、HTTP 入口都复用它，不得各自回落。
- **声明值 vs 生效值**：策略快照（`PolicySnapshotInput.approvalMode`）保留**声明值**（重放语义），
  工具授权用**生效值**（`resolveApprovalMode`）。两者不可混用。

---

## 4 失效信号（出问题时先查这些）

| 现象 | 大概率原因 |
|---|---|
| 同一会话在两条入口审批结论不同 | 某入口没接单一判定（复制了自己的规则） |
| 工作区内写仍逐条 ask，且日志 `approval:auto` 命中 0 | 边界为空（`no-workspace`）⇒ `auto-local` 分支被跳过 |
| HTTP 直调产物落在 `~/.pyapp/output` | 执行 cwd 未注入（`options.cwd` 缺失 ⇒ 工具回落 output 目录） |
| LRO 步骤写被 ask，但聊天里免问 | 端口 `resolveApprovalMode` 未接线 / 回落了声明值 |

排障入口：`~/.pyapp/data/logs/app.log` 搜 `approval:auto`（含 `reason=no-workspace|outside-workspace|no-path-arg`）。

---

## 5 验证落点

```bash
cd app
bun test tests/chat/permissionGate.test.ts tests/permission/autoModeSession.test.ts tests/chat/sessionApprovalModeDefault.test.ts
bun test tests/permission/sessionApprovalMode.test.ts tests/runtime/httpToolAuthorizationPolicy.test.ts
bun test tests/tasks/lroToolAuthorization.test.ts tests/tasks/policySnapshot.test.ts
```

真机验收读数（2026-12-13）：聊天链写文件 0 卡；HTTP 入口界内写 0 卡、界外写如实 ask；
PDCA 单步任务 `phase=completed` 且 inbox 0 卡（详见台账）。

---

## 6 相邻约束：`file_write` 只登记**产物区**（2026-12-13）

授权口径之外，`file_write` 的「**登记 / 收录**」范围也收敛了一次（`be8952dae`）——
它决定写入会不会进 `FileRegistry`（⇒ `knowledge/raw/inbound/tool_write/...`）：

| 项 | 口径 |
|---|---|
| 产物区 | `~/.pyapp/output` ∪ `<data>/workspace/**`（会话 / 任务工作区） |
| 判定函数 | `isArtifactOutputPath(resolvedPath, roots)`（`@openliri/tool-workspace` 导出，纯函数） |
| 不登记 | 仓库源码、`%TEMP%`、校验探针等产物区外路径 |
| 基准 | 与真实写盘同一个 `baseDir`（`getToolBaseDir(context)`），不得各算一次 |
| 代价 | 产物区之外的交付物不再自动可投递，需先落到 `output/` 或会话工作区 |

验证：`bun test tests/tools/fileWriteRegistryScope.test.ts`。

---

## 7 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-13 | 初版：三入口口径统一（`9d5a5b5ea` 聊天链边界同源 / `27ee8a6db` HTTP 授权 + 判定下沉 `/ 16c898c95` LRO 生效值 / `7506b3475` HTTP 写盘位置） |
| 2026-12-13 | §6 新增：`file_write` 只登记产物区（`be8952dae`）；macOS spawn 用例超时放宽（`c753d2ecf`，非功能性） |
