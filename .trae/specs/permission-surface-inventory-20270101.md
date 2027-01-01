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
| `packages/infra/src/permission/PermissionPolicies.ts`、`resolvePolicy.ts`、`permissionService.ts`、`types/PermissionDecision.ts` | 策略/决策类型/权限服务 |
| `packages/infra/src/permission/permissions.ts` | 仅保留 `getEmptyToolPermissionContext` / `ToolPermissionContext` 类型；`hasPermissionsToUseTool` 已在 #2948 删除 |

**边界**：工具/文件/MCP 的执行授权只能以 `authorizeToolCall` / `checkPermissionForTool` 为唯一决策内核；其他位置只允许构造 `AuthorizeRequest` 或作为明确领域授权输入，不得自建第二套 allow/deny 规则。

---

## 2. 并行/独立权限面清单（PERM-2/3 待收口）

### 2.1 HTTP 文件入口（#2948）

| 文件:位置 | 现状 | 迁移方向 |
|---|---|---|
| `app/src/infrastructure/http/handlers/handler-utils.ts:279` `checkFilePathPermission` | ✅ PERM-2b 已收敛：白名单/沙箱约束保留为前置输入，最终授权委托 `authorizeToolCall`（`READ_FILE→file_read`、`WRITE_FILE→file_write`；非文件权限/`ask` fail-closed） | 已无独立规则；旧函数名待评估移除并同步 allowlist |
| `app/src/infrastructure/http/LocalHTTPService.ts:697` `private checkFilePathPermission` | 异步薄委托 `_handlerCtx.checkFilePathPermission`（当前无实际调用） | 跟随 `handler-utils`；待评估删除 |
| 调用方：`file-upload-handlers.ts:174`、`knowledge-handlers.ts:1514`、`memoryHandlersSupport.ts:158`（`knowledgeDocHandlers.ts` 已不存在） | 已改为 `await checkFilePathPermission(..., SandboxPermission.READ_FILE)` | 已接入统一适配器；跨入口测试见 `app/tests/http/filePathPermission.test.ts` |

### 2.2 security 旧权限视图（#2947）

| 文件:位置 | 现状 | 迁移方向 |
|---|---|---|
| `packages/infra/src/security/SecurityPermissionView.ts:382/406`（原 `security/PermissionManager.ts`， #2947 改名消歧） | 只读同步视图/兼容查询（只同步主模块 deny 规则、默认 `allow`，无 ask/审批）；类注释已声明**不是工具执行授权入口** | PERM-3：已无生产工具授权调用点；仅保留展示/测试兼容查询，确认无消费者后按 CD07 删除 |
| `packages/infra/src/security/SecurityIntegration.ts:112` | ✅ PERM-3 已移除对 `checkToolPermission` 的调用；`checkSecurity` 仅做命令安全分析 + 沙箱要求 | 已收口；`_toolName/_input` 仅保留 API 兼容 |
| `packages/infra/src/security/CompleteSecuritySystem.ts`、`SecurityWrapper` 等 | 复用 `ChannelPermission` 的 `checkResourcePermission/checkToolPermission` | 明确域内通道/MCP 资源权限边界，不伪装为工具授权内核 |

### 2.3 通道/MCP 领域权限（#2950）

- `packages/infra/src/security/policy/ChannelPermission.ts:187/202`：`checkResourcePermission`、`checkToolPermission`（MCP server/tool 资源级策略；被 `CompleteSecuritySystem`、`packages/mcp/src/mcp/index.ts` 等复用）；
- `app/src/entrypoints/mcp.ts`：`CallTool` 已改为 `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall`（2027-01-02）；`hasPermissionsToUseTool` 已删除（#2948），不再作为 MCP 授权入口；无会话上下文时 `ask` 不建卡，如实返回未提交审批卡；
- 归类为**领域/资源策略**，不是工具执行审批的替代；需要显式类型/接口边界与迁移到统一 `AuthorizeRequest` 输入。

### 2.4 其他 `allowed` 判定面（需分类，不与工具授权混淆）

- `app/src/acp/client-helpers.ts:96`：`auto-approved`（ACP 客户端辅助策略）；
- `app/src/tools/ToolExecutor.ts:196`、`app/src/tools/pipeline/PipelineBuilder.ts:157`：工具执行管线结果；需核对是否最终都经 `permissionGate`/统一内核；
- `packages/agent/src/agent/tool-policy/index.ts:289/326/339`：子代理 tool-policy 决策（Policy disabled 等）；需在 PERM-2/3 核对是否为独立 tool policy 还是应并入统一内核；
- `packages/governance/.../GovernanceManager.ts`、`packages/hooks/.../CoreHooks.ts`、`HookExecutor.ts`：治理/hook 决定（多为 hook/override 语义，非工具授权）；
- `packages/infra/src/security/bash/DirectoryScopeRestriction.ts`：路径范围校验（沙箱边界输入，不是工具授权本身）；
- `app/src/workspace/TeamStore.ts:231`、`spiWiringSandbox.ts:74/79`：团队/调度/工作区成员权限（领域授权）。

### 2.5 已退役 fail-closed 门面

- `app/src/tools/security/ToolPermissionManager.ts`：`validatePermission` 已 fail-closed（PERM-1 #2936），仍保留旧类；按 `#2963` 废弃清理/CD01–CD07 评估删除；`lint:permission-single-source` 允许名单已登记（需在删除时同步移除）。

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

**需要进一步扩大**：PERM-2b/3 生产调用已收口；`PERMISSION_DECISION_DEF_ALLOWLIST` 现仅剩已退役门面、HTTP 文件适配器、只读安全视图与领域策略（`ChannelPermission`），待评估删除旧函数/类后缩减；PERM-4 仍可增加“新工具授权调用绕过 `authorizeToolCall`”检查（需先确认所有调用形态）。门禁当前不校验 md 引用或入口接线；MCP/HTTP/SecurityIntegration 接线守卫分别见 `app/tests/mcp/mcpToolAuthorization.test.ts`、`app/tests/http/filePathPermission.test.ts`、`app/tests/security/securityIntegrationNoToolPermissionDecision.test.ts`。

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
3. **PERM-3**：迁移 `security/SecurityPermissionView` + `SecurityIntegration`（✅ 2027-01-02 已移除唯一生产工具授权调用点；只读视图待评估删除）；
4. **PERM-2b**：HTTP 文件入口（`handler-utils` 及 3 个调用方）已统一委托 `authorizeToolCall`（✅ 2027-01-02，补 `filePathPermission.test.ts`）；MCP stdio 入口已接入统一链（✅），`packages/mcp` 资源策略仍按领域边界处理；
5. **PERM-4b / 规则文档**：每次迁移移除对应 allowlist 条目；补负向测试；更新 `tool-governance.md`/`architecture-compliance.md` 权限边界说明。

---

## 5. 未验证/风险

- MCP stdio 入口已改经 `ToolManager.executeTool`（`app/tests/mcp/mcpToolAuthorization.test.ts` 覆盖 deny/ask/allow 与接线）；真实进程级 MCP e2e 与 `packages/mcp` 资源策略实际调用链仍未逐行展开；
- HTTP 文件入口已接入统一内核（`app/tests/http/filePathPermission.test.ts` 覆盖白名单/沙箱/deny/ask/allow/权限映射）；真实 HTTP 端到端与规则持久化联动未单独跑；
- `tool-policy/index.ts` 的 `allowed` 判定是否影响子代理工具权限需核对（可能为独立策略层）；
- `ToolExecutor`/`PipelineBuilder` 的 `allowed: true` 可能是管线本地结果而非授权判定，需按调用链确认后再收口，禁止误删；
- 本清单仅覆盖权限定义/入口，未对每个业务工具的 `requireApproval`/工具策略全量列举（后续由权限单例/门禁与测试覆盖）。
