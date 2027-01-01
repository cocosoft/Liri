# PERM-0 权限调用面审计清单（2027-01-01）

- 状态：📐 PERM-0 输出（只读审计基线；2027-01-02 按当前实现同步 MCP/security/HTTP 文件入口）
- 来源：`.trae/specs/core-skeleton-hardening-permission-20270101.md`；Issue #2936 / #2947 / #2948 / #2950 / #2949
- 扫描范围：`app/src`、`packages`（生产源码；测试夹具另见测试文件）

---

## 1. 统一决策内核（唯一允许的 tool/file 授权核心）

| 位置 | 职责 |
|---|---|
| `packages/infra/src/permission/authorizeToolCall.ts` | 统一 `authorizeToolCall` / `AuthorizeOutcome`（工具授权入口） |
| `packages/infra/src/permission/PermissionManager.ts` | `checkPermissionForTool` + 单例规则加载 |
| `packages/infra/src/permission/manager/toolPermission.ts` | `checkPermissionForTool` 实现/决策管线 |
| `packages/infra/src/permission/manager/decisionPipeline.ts` | 决策管线（规则/风险/策略组合） |
| `packages/infra/src/permission/PermissionChecker.ts` | 工具风险/只读分类与解析 |
| `packages/infra/src/permission/resolvePolicy.ts`、`types/PermissionDecision.ts` | 策略/决策类型（原 `PermissionPolicies.ts` / `PermissionService.ts` / `PermissionCache.ts` 已删除） |
| `packages/infra/src/permission/permissions.ts` | 仅保留 `getEmptyToolPermissionContext` / `ToolPermissionContext` 类型；`hasPermissionsToUseTool` 已在 #2948 删除 |
| `packages/infra/src/permission/httpFileAccessAdapter.ts` | HTTP 文件边界适配器（白名单/沙箱前置 + `authorizeToolCall`；PERM-2b） |

**边界**：工具/文件/MCP 的执行授权只能以 `authorizeToolCall` / `checkPermissionForTool` 为唯一决策内核；其他位置只允许构造 `AuthorizeRequest` 或作为明确领域授权输入，不得自建第二套 allow/deny 规则。

---

## 2. 并行/独立权限面清单（PERM-2/3 待收口）

### 2.1 HTTP 文件入口（#2948）

| 文件:位置 | 现状 | 迁移方向 |
|---|---|---|
| `packages/infra/src/permission/httpFileAccessAdapter.ts` `checkFilePathPermission` | ✅ PERM-2b 已收敛并迁入统一权限包：白名单/沙箱约束保留为前置输入，最终授权委托 `authorizeToolCall`（`READ_FILE→file_read`、`WRITE_FILE→file_write`；非文件权限/`ask` fail-closed，无会话上下文不建卡）；返回结构化 `{ allowed, reason }` 供 403 如实归因 | 已无 app 层决策定义；allowlist 条目已移除 |
| `app/src/infrastructure/http/handlers/handler-utils.ts` | 仅 re-export 上述 adapter 供 `HandlerCtx`/既有调用方使用 | 无独立规则；后续可按需收敛直接引用 |
| `app/src/infrastructure/http/LocalHTTPService.ts` `checkFilePathPermission` | ✅ 已删除死薄转发（2027-01-02，无调用方）；`handler-utils` 为唯一文件边界 adapter | 无需迁移；allowlist 已移除该文件条目 |
| 调用方（既有检查点）：`file-upload-handlers.ts:175`、`knowledge-handlers.ts:1515`、`memoryHandlersSupport.ts:159`（`knowledgeDocHandlers.ts` 已不存在） | 已改为 `await checkFilePathPermission(..., SandboxPermission.READ_FILE)` 并按 `reason` 返回 403 文案 | 仅覆盖既有 `checkFilePathPermission` 调用点；其他未调用该函数的文件端点不在本项范围；测试见 `app/tests/http/filePathPermission.test.ts` |

### 2.2 security 旧权限视图（#2947）

| 文件:位置 | 现状 | 迁移方向 |
|---|---|---|
| ~~`packages/infra/src/security/SecurityPermissionView.ts`~~（原 `security/PermissionManager.ts`， #2947 改名消歧） | ✅ 已按 PERM-3 删除（2027-01-02，零生产消费者；规则注入端口 `permissionRuleSource` 同步删除）；`CompleteSecuritySystem`/`SecurityIntegration` 移除 `getPermissionManager` | 同名双轨彻底移除；状态/规则读取统一走 `PermissionManager` |
| `packages/infra/src/security/SecurityIntegration.ts` | ✅ PERM-3 已移除视图依赖；`checkSecurity` 仅做命令安全分析 + 沙箱要求（`_toolName/_input` 仅 API 兼容） | 已收口 |
| `packages/infra/src/security/CompleteSecuritySystem.ts`、`SecurityWrapper` 等 | 复用 `ChannelPermission` 的 `checkChannelResourcePermission/checkChannelToolPermission` | 明确域内通道/MCP 资源权限边界，不伪装为工具授权内核 |

### 2.3 通道/MCP 领域权限（#2950）

- `packages/infra/src/security/policy/ChannelPermission.ts`：`checkChannelResourcePermission`、`checkChannelToolPermission`（MCP server/tool 资源级策略；被 `CompleteSecuritySystem`、`packages/mcp/src/mcp/index.ts` 等复用）；布尔辅助 `isToolAccessAllowed`/`isResourceAccessAllowed` 仅 `always_allow` 返回 true，`sendChannelPermissionRequest` 未实现前返回 `denied`（fail-closed，测试 `app/tests/security/channelPermissionBoundary.test.ts`）；
- `app/src/entrypoints/mcp.ts`：`CallTool` 已改为 `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall`（2027-01-02）；`hasPermissionsToUseTool` 已删除（#2948），不再作为 MCP 授权入口；无会话上下文时 `ask` 不建卡，如实返回未提交审批卡；
- 归类为**领域/资源策略**，不是工具执行审批的替代；需要显式类型/接口边界与迁移到统一 `AuthorizeRequest` 输入。

### 2.4 其他 `allowed` 判定面（需分类，不与工具授权混淆）

- `app/src/acp/client-helpers.ts:91`：`resolvePermissionRequest`（仅 `app/src/acp/index.ts` barrel 导出，无生产调用）——已核对为 ACP 协议外围审批辅助，非执行授权；不得替代统一内核；
- `app/src/tools/ToolExecutor.ts`、`app/src/tools/pipeline/PipelineBuilder.ts`：已核对为统一内核/管线上下文结果，非独立放行链；
- ~~`packages/agent/src/agent/tool-policy/index.ts`~~：`ToolPolicyManager` 旧轨（sender owner/allow/deny 预过滤，仅 barrel 导出、无生产/测试消费者）已删除（2027-01-02，PERM-3）；`packages/agent` barrel 同步移除导出；
- `packages/governance/.../GovernanceManager.ts`、`packages/hooks/.../CoreHooks.ts`、`HookExecutor.ts`：治理/hook 决定；`GovernanceManager.canExecute` / `executeGovernanceCheck` 复用统一 `PermissionManager` 并按会话上下文判定，`deny`/`ask` 均不放行（ask fail-closed，`app/tests/governance/governanceAskFailClosed.test.ts`）；权限 hook `allow` 已加固为必须先过安全地板/硬 deny（`evaluateDenyForHookAllow`，`app/tests/permission/permissionHookDenyPriority.test.ts`），不再掠过 deny（TG01 R-1）；
- `packages/infra/src/security/bash/DirectoryScopeRestriction.ts`：路径范围校验（沙箱边界输入，不是工具授权本身）；已改用 `canonicalizeWorkspacePath`/`isPathWithin` 拒绝符号链接/junction 越界（`app/tests/security/directoryScopeBoundary.test.ts`）；
- `packages/hooks/src/hooks/utils/SecurityManager.ts`：hooks 路径/命令校验（领域边界输入）；已改用 `isPathWithin` 修复相邻前缀越界、`blockedPaths` 按原始与规范化路径大小写不敏感比对（`app/tests/security/securityManagerPathBoundary.test.ts`）；`validateCommand` 已按命令基名 / Windows 可执行后缀 / 大小写归一匹配 blocked 命令与白名单（`securityManagerCommandBoundary.test.ts`）；
- `packages/infra/src/security/files/ReadProtectionService.ts`：敏感文件/内部缓存读取保护（领域边界输入）；已按 `canonicalizeWorkspacePath` 解析符号链接 / junction（`app/tests/security/readProtectionSymlink.test.ts`）；
- `app/src/workspace/TeamStore.ts:231`、`spiWiringSandbox.ts:74/79`：团队/调度/工作区成员权限（领域授权）；边界测试 `app/tests/workspace/teamStorePermissionBoundary.test.ts`。

### 2.5 已退役 fail-closed 门面

- ~~`app/src/tools/security/ToolPermissionManager.ts`~~：已按 #2963 删除（2027-01-02，零生产消费者；工具系统状态改由统一 `PermissionManager.getInstance().getMode()` 提供）；`lint:permission-single-source` allowlist 条目同步移除。
- ~~`packages/infra/src/security/PermissionWrapper.ts`~~：零消费者安全包装器，已删除（2027-01-02）；`security/index.ts` 类型出口同步移除。
- ~~`packages/infra/src/security/permission/**`~~（旧版 InteractiveHandler / SwarmWorkerHandler / CoordinatorHandler / PermissionAuditLogger / PermissionContextBuilder 等 CC 对齐权限处理器）与 ~~`packages/infra/src/security/GroupPolicy.ts`~~：零生产/测试消费者，已删除（2027-01-02）；执行授权统一走 `infra/permission`。
- ~~`packages/infra/src/permission/PermissionPolicies.ts`~~：废弃旧并行策略（`PermissionPolicyManager` / `checkDangerousCommand` / 旧 `validatePath` 字符串前缀校验），零生产调用、仅观察期废弃告警测试；已删除（2027-01-02）并同步移除 barrel 出口与测试；执行/路径判定统一走 `authorizeToolCall` 与 `guards/pathBoundary`。
- ~~`packages/infra/src/permission/PermissionService.ts`~~（未导出、零生产/测试消费者的旧权限门面）与 ~~`packages/infra/src/permission/PermissionCache.ts`~~（`checkPermissionsWithCache` 等零消费者旧缓存层）：已删除（2027-01-02）；执行授权统一走 `authorizeToolCall`，不再保留旁路门面/缓存。
- ~~`packages/infra/src/permission/integrations/FilePermission.ts`~~（零外部引用）与 ~~`BashPermission.ts`~~（仅自身注入测试引用、注释明确无生产接线）及对应测试：旧版文件/Bash 权限集成（含重复危险命令表与默认 allow 分支），已删除（2027-01-02）；执行授权统一走 `authorizeToolCall` / 路径边界守卫。

---

## 3. 门禁现状（PERM-4 已执行）

`scripts/lint-permission-single-source.ts` 已覆盖：
- ① 危险命令/只读命令表唯一来源；
- ② ③ 第二份命令字面表检测；
- ④ 工具规则 HTTP 写入口唯一；
- ⑤ ask 出口终局预检登记；
- ⑥ 权限运行时单例（禁止另建 `createPermissionManager`）；
- ⑦ deny 先于 allowlist；
- ⑧ 恒允许 `validatePermission` 桩检测；
- ⑨ 统一内核外权限决策入口定义检测（旧入口登记在 `PERMISSION_DECISION_DEF_ALLOWLIST`，已更新为 `SecurityPermissionView` 路径；含本清单 §2.1/2.2/2.3/2.5 对应文件）。

**需要进一步扩大**：PERM-2b/3 生产调用已收口；`PERMISSION_DECISION_DEF_ALLOWLIST` 已移除 `LocalHTTPService.ts` 死薄转发、`ToolPermissionManager` 退役门面、`SecurityPermissionView` 同步读取视图（同步删除 `permissionRuleSource` 端口）与 HTTP 文件适配器（已迁入统一权限包 `httpFileAccessAdapter.ts`），`ChannelPermission` 已改领域专用名 `checkChannelResourcePermission`/`checkChannelToolPermission`，**allowlist 当前为空**；PERM-4 仍可增加“新工具授权调用绕过 `authorizeToolCall`”检查（需先确认所有调用形态）。门禁当前不校验 md 引用或入口接线；MCP/HTTP/SecurityIntegration 接线守卫分别见 `app/tests/mcp/mcpToolAuthorization.test.ts`、`app/tests/http/filePathPermission.test.ts`、`app/tests/security/securityIntegrationNoToolPermissionDecision.test.ts`。

---

## 3.1 PERM-2a 核对结论（2027-01-01；2027-01-02 更新 MCP）

- `app/src/tools/ToolExecutor.ts#checkPermissions`：**合法**——工具自身 `checkPermissions` 只能收紧，随后仍经 `resolvePolicy(...)` 统一判定；`deny`/`ask` 分别拒绝/交回调用方，末尾 `allowed: true` 仅在两关通过后返回，不是独立放行链；
- `app/src/tools/pipeline/PipelineBuilder.ts`：`ctx.allowed: true` 是中间件管线上下文初始字段，不是权限决策，不应误判为权限桩；
- `app/src/acp/client-helpers.ts#resolvePermissionRequest`：ACP 协议的自动审批辅助判断，属外围协议/审批交互层；需在 PERM-2b/3 明确其与统一授权内核的边界（不应直接作为工具执行授权替代）；
- `packages/agent/src/agent/tool-policy/index.ts#evaluate`：sender owner/deny/allow 的工具策略层，属 domain policy；需明确作为 `AuthorizeRequest` 输入或保留为独立预过滤层，禁止与统一内核各判一套；
- 结论：目前未发现 ToolExecutor 绕过统一判定；MCP stdio 入口（`handleMcpCallTool`）与 HTTP 文件入口（`handler-utils` adapter）均已接入 `authorizeToolCall`；PERM-3 已移除 `SecurityIntegration` 对 `SecurityPermissionView` 的工具授权调用；剩余重点是 ACP/tool-policy 边界与 `ChannelPermission`/Team/Identity 等领域权限的显式分层。

## 4. 建议实施顺序（不碰活跃会话迭代文件优先）

1. **PERM-0（本文件）**：冻结上述调用面/边界（✅ 2027-01-02 已同步当前实现）；
2. **PERM-2a（可先做）**：核对 `ToolExecutor`/`PipelineBuilder`/`acp`/`tool-policy` 是否已最终委托统一内核，补齐“调用统一内核”的静态约束（✅ 已完成核对，见 §3.1）；
3. **PERM-3**：迁移 `security/SecurityPermissionView` + `SecurityIntegration`（✅ 2027-01-02 已移除唯一生产工具授权调用点；同步读取视图待评估删除）；
4. **PERM-2b**：HTTP 文件入口（`handler-utils` 及 3 个调用方）已统一委托 `authorizeToolCall`（✅ 2027-01-02，补 `filePathPermission.test.ts`）；MCP stdio 入口已接入统一链（✅），`packages/mcp` 资源策略仍按领域边界处理；
5. **PERM-4b / 规则文档**：每次迁移移除对应 allowlist 条目；补负向测试；更新 `tool-governance.md`/`architecture-compliance.md` 权限边界说明。

---

## 5. 未验证/风险

- MCP stdio 入口已改经 `ToolManager.executeTool`（`app/tests/mcp/mcpToolAuthorization.test.ts` 覆盖 deny/ask/allow 与接线）；真实进程级 MCP e2e 与 `packages/mcp` 资源策略实际调用链仍未逐行展开；
- HTTP 文件入口已接入统一内核（`app/tests/http/filePathPermission.test.ts` 覆盖白名单/沙箱/deny/ask/allow/权限映射）；真实 HTTP 端到端与规则持久化联动未单独跑；
- ACP `resolvePermissionRequest` 已核对为无生产消费者的协议辅助；旧 `ToolPolicyManager`（`agent/tool-policy`）已删除（PERM-3）；领域权限边界已落规则 `tool-governance.md` TG01.1 / `architecture-compliance.md` R06-012；`ChannelPermission` / `TeamStore` / `SecurityManager` / `ReadProtectionService` / `DirectoryScopeRestriction` 领域边界测试已补；租户隔离全量回归 29 文件 123 用例：117 pass / 6 fail（`tenantRegistration` / `tenantUserAdmin` / `tenantUserCreateValidation` / `commandSessionTenantTokenGuard` 的既有注册/口令/会话归属失败，单独复跑同样失败，未涉及本任务改动）；
- `tool-policy/index.ts` 的 `allowed` 判定是否影响子代理工具权限需核对（可能为独立策略层）；
- `ToolExecutor`/`PipelineBuilder` 的 `allowed: true` 可能是管线本地结果而非授权判定，需按调用链确认后再收口，禁止误删；
- 本清单仅覆盖权限定义/入口，未对每个业务工具的 `requireApproval`/工具策略全量列举（后续由权限单例/门禁与测试覆盖）。
