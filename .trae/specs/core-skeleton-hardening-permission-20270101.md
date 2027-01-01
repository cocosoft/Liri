# 核心骨架硬化 1/3：权限单一决策链（0.5.0 最小切片，2027-01-01）

- 状态：🚧 进行中（2027-01-02 同步：PERM-1 已删除旧门面（#2963）、PERM-2 MCP/HTTP 文件入口已统一、PERM-3 已删除 security 权限视图与规则注入端口、PERM-4b/5 已缩减 allowlist 并把入口/领域边界写入规则、PERM-6 领域边界测试已补（ChannelPermission/TeamStore/SecurityManager/ReadProtection/DirectoryScope）、权限 hook allow 已加固为不得越过 deny、治理层 ask 已改为 fail-closed；租户隔离全量回归 29 文件 123 用例 117 pass / 6 既有失败（注册/口令/会话归属，未涉及本任务改动））
- 来源审计：[核心骨架逃逸清单 v0](core-skeleton-escape-audit-20270101.md) §3
- 目标窗口：0.5.0 前完成 P0（安全逃逸点清零 + 入口统一 + 负向门禁）；P1 领域权限边界可随后续迭代

---

## 1. 现状与问题（证据）

### 1.1 已有收敛（应保留）

- 工具执行授权链：
  - `packages/infra/src/permission/PermissionManager.ts` → `checkPermissionForTool`；
  - `packages/infra/src/permission/authorizeToolCall.ts` 统一 `AuthorizeOutcome`；
  - `app/src/chat/services/permissionGate.ts` 调用统一入口；
  - MCP stdio 入口 `app/src/entrypoints/mcp.ts` → `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall`（2027-01-02 修复，补 `mcpToolAuthorization.test.ts`）；
  - HTTP 文件入口 `app/src/infrastructure/http/handlers/handler-utils.ts` → `authorizeToolCall`（2027-01-02 PERM-2b，白名单/沙箱约束保留为前置输入）；
- `scripts/lint-permission-single-source.ts` 已约束危险/只读命令表、`PermissionManager.getInstance()` 单例、审批可执行性、Bash deny 顺序等。

### 1.2 逃逸点

| ID | 证据 | 风险 |
|---|---|---|
| PERM-01 | ✅ 已关闭：`app/src/tools/security/ToolPermissionManager.ts` 先 fail-closed（#2936），已按 #2963 删除（2027-01-02，零生产消费者）；工具系统状态改由统一 `PermissionManager.getInstance().getMode()` 提供，allowlist 条目移除 | 放行桩已删除，无调用面 |
| PERM-02 | ✅ 已关闭：`SecurityPermissionView` / `permissionRuleSource` 已按 PERM-3 删除（2027-01-02，零生产消费者）；`SecurityIntegration.checkSecurity` 仅做安全分析 + 沙箱要求，`CompleteSecuritySystem`/`SecurityIntegration` 移除 `getPermissionManager`；安全状态/规则读取统一走 `PermissionManager` | 同名双轨彻底移除，无第二套工具权限判定 |
| PERM-03 | ✅ 基本收口：MCP stdio 入口已走 `handleMcpCallTool → executeMcpToolCall → ToolManager.executeTool → authorizeToolCall`（2027-01-02）；HTTP 文件入口 `handler-utils.checkFilePathPermission` 已委托 `authorizeToolCall`（2027-01-02 PERM-2b，白名单/沙箱保留输入，ask fail-closed）；工具走 `permissionGate`/`authorizeToolCall` | 工具/HTTP/MCP 入口统一到同一决策内核；领域资源策略仍独立 |
| PERM-04 | 🚧 已扩展：`lint-permission-single-source.ts` 现覆盖 ①–⑨（含恒允许桩/决策定义白名单），但不检查 md 引用或入口接线；已补 `mcpToolAuthorization.test.ts`、`filePathPermission.test.ts`、`securityIntegrationNoToolPermissionDecision.test.ts` | 第二决策入口主要通过定义白名单被拦；文档/接线漂移仍需测试守护 |
| PERM-05 | ✅ 已文档化（2027-01-02）：`ChannelPermission`、`TeamStore.hasPermission`、`SecurityManager.validatePath` 等领域权限边界见 `tool-governance.md` TG01.1 / `architecture-compliance.md` R06-012；领域授权审计与租户隔离专项测试归 PERM-6 | 领域权限不得替代执行授权；测试项待 PERM-6 |

调用面只读统计（需在实施前复核）：`PermissionManager.getInstance` 31 处/19 文件；`SandboxPermission` 122 处/34 文件；`checkFilePathPermission` 13 处/7 文件；`checkResourcePermission` 9 处/6 文件；`checkToolPermission` 10 处/7 文件。

---

## 2. 目标与非目标

### 目标

- G1：**无恒允许权限桩**：消除/封死 `ToolPermissionManager` 类放行桩，任何未接入真实判定链的调用 fail-closed。
- G2：**工具/文件 HTTP/MCP 的授权收敛到同一决策内核**，沙箱/审批/角色/租户约束作为统一输入，而不是各自实现一套判断。
- G3：**权限类命名/职责唯一**：`permission/` 与 `security/` 的 `PermissionManager` 不再同名歧义；保留的列为明确领域授权并标明不是工具执行授权。
- G4：**负向门禁可证明第二入口/放行桩会失败**；权限变更具备跨入口一致性测试。

### 非目标

- 不重做审批 UI/交互、不改变用户可见审批策略；
- 不把租户/团队/通道成员权限硬塞进工具 PermissionManager（它们可以是独立领域授权，但必须走明确接口与审计）；
- 不新建大一统安全框架；优先复用现有 `infra/permission` 决策链与沙箱/审批组件；
- 不保留双轨实现：迁移期只允许一个**委托到统一内核的适配器**，不允许两套规则各判。

---

## 3. 目标契约（最小）

```text
业务边界适配器（工具执行 / HTTP 文件 / MCP / 通道）
      │  构造 AuthorizeRequest（subject, action, resource, context, sandboxBoundary, approvalMode）
      ▼
统一授权决策内核（infra/permission）
  - 规则加载（唯一 PermissionManager 实例）
  - 路径/沙箱/角色/租户/自主度/审批约束组合
  - 返回统一 AuthorizeOutcome（allow / ask / deny + reason + requiredApproval）
      │
      ├─ allow：放行
      ├─ ask：走既有审批/Inbox 通路（不另建第二审批）
      └─ deny：如实归因（permission_denied / sandbox_denied）
```

领域授权（Team membership / Channel DM policy / ChannelPermission / TeamStore）继续独立存在，但：
- 只允许通过各自 domain API 调用；
- 在文档/类型命名上明确与工具执行授权区分；
- 如被用于“是否可执行工具/动作”，必须把结果作为 `AuthorizeRequest` 的输入交给统一内核。

---

## 4. 实施任务拆分（建议按顺序独立提交）

> **实施进展（2027-01-02）**：PERM-0 已完成并同步；PERM-1 已 fail-closed（#2936）并删除旧 `ToolPermissionManager`（#2963）；PERM-2 MCP stdio 与 HTTP 文件入口均已接入统一链（补 `mcpToolAuthorization.test.ts` / `filePathPermission.test.ts`）；PERM-3 已删除 `SecurityPermissionView` / `permissionRuleSource` 及其旧测试（2027-01-02），`SecurityIntegration`/`CompleteSecuritySystem` 移除 `getPermissionManager`，安全规则读取统一走 `PermissionManager`；PERM-4 已扩 ①–⑨ 并移除 `LocalHTTPService` / `ToolPermissionManager` / `SecurityPermissionView` allowlist；PERM-5 已更新 `tool-governance.md` TG01.1 / `architecture-compliance.md` R06-012 + 三份权限 spec；ACP/tool-policy 已核对无生产消费者，领域边界已文档化；PERM-6 已补 `ChannelPermission` 与 `TeamStore` 边界测试，租户隔离/领域审计待补；权限 hook `allow` 已加固为不得越过 deny（`permissionHookDenyPriority.test.ts`）；治理层 `ask` 已改为 fail-closed（`governanceAskFailClosed.test.ts`）；`ChannelPermission` 布尔辅助仅 `always_allow` 放行、`sendChannelPermissionRequest` 未实现前返回 `denied`（`channelPermissionBoundary.test.ts`）；HTTP 文件适配器已迁入 `packages/infra/src/permission/httpFileAccessAdapter.ts`，`handler-utils` 仅薄转发；`ChannelPermission` 已改领域专用名 `checkChannelResourcePermission`/`checkChannelToolPermission`，allowlist 当前为空；hooks `SecurityManager.validatePath` 已用 `isPathWithin` 修复相邻前缀越界（`securityManagerPathBoundary.test.ts`）；零消费者 `PermissionWrapper`、旧版 `security/permission/**` 处理器、`GroupPolicy.ts` 与旧 `agent/tool-policy` 已删除；`ReadProtectionService.checkReadAccess` 已按规范化真实路径拦截符号链接/junction 绕过（`readProtectionSymlink.test.ts`）；`DirectoryScopeRestriction` 符号链接范围检查已修复（`directoryScopeBoundary.test.ts`）；`SecurityManager.validatePath` 的 `blockedPaths` 已按原始与规范化路径大小写不敏感比对（`securityManagerPathBoundary.test.ts`）；`SecurityManager.validateCommand` 已按命令基名/Windows 可执行后缀/大小写归一拦截（`securityManagerCommandBoundary.test.ts`）；旧权限集成 `permission/integrations/*`（FilePermission/BashPermission）及对应测试已删除（零生产消费者）；废弃旧并行策略 `permission/PermissionPolicies.ts` 及其观察期测试已删除（零生产调用）；零消费者旧门面 `PermissionService.ts` 与旧缓存层 `PermissionCache.ts` 已删除。

| 任务 | 内容 | 验收 |
|---|---|---|
| **PERM-0 审计冻结** | 列出所有 `PermissionManager` 定义/实例化、`check*Permission`/`authorize*`/`hasPermission*` 调用点，标注「工具执行 / HTTP 文件 / MCP / 沙箱 / 通道 / 租户 / 成员」归属；固化允许保留的领域接口清单 | 清单文档 + 无未分类调用点；当前测试基线通过 |
| **PERM-1 清除放行桩** | `ToolPermissionManager`：按 CD07 完成删除或改为 fail-closed（调用即抛/返回 deny + 明确错误），移除 `@deprecated` 假实现；检查测试/路由/生成代码无依赖 | 全仓无 `allowed: true` 权限桩；新增调用会 fail-closed；负向测试覆盖 |
| **PERM-2 HTTP/MCP 接入统一内核** | MCP stdio 入口已接入 `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall`（2027-01-02）；HTTP `handler-utils.checkFilePathPermission` 已委托 `authorizeToolCall`（PERM-2b 2027-01-02，白名单/沙箱保留前置输入，`ask` fail-closed）；保留审批语义 | 同一资源/主体在工具、HTTP、MCP 入口得到一致 allow/ask/deny；跨入口测试（已补 `mcpToolAuthorization.test.ts` / `filePathPermission.test.ts`） |
| **PERM-3 解决双 PermissionManager 歧义** | `packages/infra/src/security/SecurityPermissionView.ts` 已按 CD07 删除（2027-01-02，零生产消费者；`permissionRuleSource` 同步删除）；`SecurityIntegration.checkSecurity` 仅做安全分析 + 沙箱要求，`CompleteSecuritySystem`/`SecurityIntegration` 移除 `getPermissionManager`；`CompleteSecuritySystem`/`PermissionWrapper` 同步评估 | 全仓仅一个 `PermissionManager` 名称/职责；第二套安全权限视图/工具授权判定已删除；测试全绿 |
| **PERM-4 负向门禁扩展** | 扩展 `scripts/lint-permission-single-source.ts`：禁止新增 `allowed: true` 权限桩、禁止非 `infra/permission` 文件定义工具授权决策函数、要求 HTTP/MCP/工具入口调用统一 `authorize*`；输入缺失 fail-closed；门禁自证 | 门禁负向样例（新增桩/第二决策入口/绕过调用）必红；现有代码通过 |
| **PERM-5 规则与文档同步** | 更新 `tool-governance.md` / `architecture-compliance.md` / 相关 spec：明确工具/文件/MCP/沙箱/领域权限边界与唯一决策链；删除过时旧路径说明 | 规则无冲突；`lint:arch` / permission gate 通过 |
| **PERM-6（P1，非 0.5.0 阻断）** | 通道/团队/租户领域授权与统一内核的边界测试、审计归因、租户隔离回归；`ChannelPermission`（`channelPermissionBoundary.test.ts`）、`TeamStore`（`teamStorePermissionBoundary.test.ts`）、`SecurityManager`（`securityManagerPathBoundary.test.ts`）、`ReadProtectionService`（`readProtectionSymlink.test.ts`）、`DirectoryScopeRestriction`（`directoryScopeBoundary.test.ts`）边界测试已补；租户隔离全量回归 29 文件 123 用例：117 pass / 6 既有失败（`tenantRegistration` / `tenantUserAdmin` / `tenantUserCreateValidation` / `commandSessionTenantTokenGuard`，与本任务改动无关，单独复跑同样失败） | 领域权限测试 + 安全回归（剩余 6 个既有失败待对应会话处理） |

---

## 5. 测试与验收矩阵

- **一致性**：同一文件读/写请求经工具、HTTP、MCP 三入口，在相同规则/沙箱/审批模式下结论一致；
- **MCP 入口**：`app/src/entrypoints/mcp.ts` 的 `CallTool` 经 `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall`；deny/ask 不执行工具，由 `app/tests/mcp/mcpToolAuthorization.test.ts` 覆盖；
- **HTTP 文件入口**：`handler-utils.checkFilePathPermission` 保留白名单/沙箱前置校验并委托 `authorizeToolCall`（`READ_FILE→file_read`、`WRITE_FILE→file_write`，非文件权限/ask fail-closed），由 `app/tests/http/filePathPermission.test.ts` 覆盖；
- **Security 视图边界**：`SecurityPermissionView` 及 `permissionRuleSource` 已删除；`SecurityIntegration.checkSecurity` 仅做安全分析 + 沙箱要求，`app/tests/security/securityIntegrationNoToolPermissionDecision.test.ts` 锁定源码不再引用旧视图/`checkToolPermission`；
- **领域边界**：`ChannelPermission` 默认 fail-closed `ask_each_time` 与 tool/resource 覆盖规则由 `channelPermissionBoundary.test.ts` 覆盖；`TeamStore` 角色/持久化由 `teamStorePermissionBoundary.test.ts` 覆盖；`SecurityManager` / `ReadProtectionService` / `DirectoryScopeRestriction` 路径与符号链接边界分别由 `securityManagerPathBoundary.test.ts` / `readProtectionSymlink.test.ts` / `directoryScopeBoundary.test.ts` 覆盖；租户隔离全量回归 29 文件 123 用例：117 pass / 6 既有失败（注册/口令/会话归属，未涉及本任务改动）；
- **放行桩**：`ToolPermissionManager` 已不存在或任何调用 fail-closed；静态门禁能拦截新增桩；
- **双轨**：全仓同名 `PermissionManager` 仅剩一个职责；`security/` 若保留必须改名且不被当作工具授权内核；
- **审批**：`ask` 不执行工具；有会话/审批通道时走原 Inbox/审批链并提交卡片，无会话上下文的入口（MCP stdio、HTTP 文件入口）不建卡并如实返回“未提交审批卡”且 fail-closed；批准后不会再次被另一层否决（既有 INV-EC-A1/A2 不回归）；
- **失败归因**：`permission_denied` / `sandbox_denied` 如实，不伪装成功/失败；
- **门禁**：`lint-permission-single-source.ts` 负向样例失败；`lint:arch`、权限相关测试、typecheck 通过。

---

## 6. 风险、回滚与开放问题

- **安全回归风险**：迁移入口时必须保持 deny 先于 allowlist、审批预检与沙箱约束顺序；每步独立提交可回滚。
- **CD07 删除限制**：删除安全/权限关键文件需附调用面证据与替代方案，不能仅凭静态零引用。
- **开放问题（实施前审计确认）**：
  1. ✅ `security/SecurityPermissionView.ts` 与 `permissionRuleSource.ts` 已按 PERM-3 删除（2027-01-02）；`Security` 命令规则数改读统一 `PermissionManager`，`CompleteSecuritySystem`/`SecurityIntegration` 移除 `getPermissionManager`；
  2. `ChannelPermission`/`TeamStore` 的权限是否只用于准入决策而非工具授权？按审计结果决定是否进入统一 `AuthorizeRequest`；
  3. 是否需要在 0.5.0 前新增规则 ID（如权限单一决策链不变量）并登记 `invariant-registry`，还是先以现有 `TG`/`INV-EC` 规则 + 负向门禁覆盖。
