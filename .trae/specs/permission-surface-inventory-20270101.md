# PERM-0 权限调用面审计清单（2027-01-01）

- 状态：📐 PERM-0 输出（只读审计；PERM-2/3 实施前冻结）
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
| `packages/infra/src/permission/permissions.ts` | `hasPermissionsToUseTool` 导出（MCP 也经由此入口） |

**边界**：工具/文件/MCP 的执行授权只能以 `authorizeToolCall` / `checkPermissionForTool` 为唯一决策内核；其他位置只允许构造 `AuthorizeRequest` 或作为明确领域授权输入，不得自建第二套 allow/deny 规则。

---

## 2. 并行/独立权限面清单（PERM-2/3 待收口）

### 2.1 HTTP 文件入口（#2948）

| 文件:位置 | 现状 | 迁移方向 |
|---|---|---|
| `app/src/infrastructure/http/handlers/handler-utils.ts:279` `checkFilePathPermission` | 旧 HTTP 文件授权检查（`SandboxPermission.READ_FILE` 等），独立于 tool `permissionGate` | 适配为构造统一授权请求或调用统一内核的文件边界 adapter；保留沙箱约束为输入 |
| `app/src/infrastructure/http/LocalHTTPService.ts:697` `private checkFilePathPermission` | 委托 `_handlerCtx.checkFilePathPermission` | 跟随 `handler-utils` 迁移；不要保留第二套逻辑 |
| 调用方：`file-upload-handlers.ts:174`、`knowledge-handlers.ts:1514`、`knowledgeDocHandlers.ts:164`、`memoryHandlersSupport.ts:158` | 直接调用 `checkFilePathPermission(..., SandboxPermission.READ_FILE)` | PERM-2 改为统一 adapter/接口，补跨入口（HTTP/工具/MCP）一致性测试 |

### 2.2 双 `PermissionManager` 与 security 权限面（#2947）

| 文件:位置 | 现状 | 迁移方向 |
|---|---|---|
| `packages/infra/src/security/PermissionManager.ts:382/406` | `checkToolPermission` / `checkResourcePermission`，另一套同名 `PermissionManager`（546 行） | PERM-3：区分域内资源权限 vs 工具执行授权；能委托则包裹统一内核，纯领域用途改名并声明边界；确认无消费者后按 CD07 删除 |
| `packages/infra/src/security/SecurityIntegration.ts:112` | 调用 `permissionManager.checkToolPermission` | 跟随 PERM-3 迁移；核对是否应改走工具授权内核 |
| `packages/infra/src/security/CompleteSecuritySystem.ts`、`SecurityWrapper` 等 | 复用 `ChannelPermission` 的 `checkResourcePermission/checkToolPermission` | 明确域内通道/MCP 资源权限边界，不伪装为工具授权内核 |

### 2.3 通道/MCP 领域权限（#2950）

- `packages/infra/src/security/policy/ChannelPermission.ts:187/202`：`checkResourcePermission`、`checkToolPermission`（MCP server/tool 资源级策略；被 `CompleteSecuritySystem`、`packages/mcp/src/mcp/index.ts` 等复用）；
- `packages/infra/src/permission/permissions.ts:117`：`hasPermissionsToUseTool`（MCP/permission 入口），当前调用点包含 `app/src/entrypoints/mcp.ts:69`；
- 归类为**领域/资源策略**，不是工具执行审批的替代；需要显式类型/接口边界与迁移到统一 `AuthorizeRequest` 输入。

### 2.4 其他 `allowed` 判定面（需分类，不与工具授权混淆）

- `app/src/acp/client-helpers.ts:96`：`auto-approved`（ACP 客户端辅助策略）；
- `app/src/tools/ToolExecutor.ts:196`、`app/src/tools/pipeline/PipelineBuilder.ts:157`：工具执行管线结果；需核对是否最终都经 `permissionGate`/统一内核；
- `packages/agent/src/agent/tool-policy/index.ts:289/326/339`：子代理 tool-policy 决策（Policy disabled 等）；需在 PERM-2/3 核对是否为独立 tool policy 还是应并入统一内核；
- `packages/governance/.../GovernanceManager.ts`、`packages/hooks/.../CoreHooks.ts`、`HookExecutor.ts`：治理/hook 决定（多为 hook/override 语义，非工具授权）；
- `packages/infra/src/security/bash/DirectoryScopeRestriction.ts`：路径范围校验（沙箱边界输入，不是工具授权本身）；
- `app/src/workspace/TeamStore.ts:231`、`ScheduleIdentity.hasPermission`、`spiWiringSandbox.ts:74/79`：团队/调度/工作区成员权限（领域授权）。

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
- ⑨ 统一内核外权限决策入口定义检测（旧入口登记在 `PERMISSION_DECISION_DEF_ALLOWLIST`，含本清单 §2.1/2.2/2.3/2.5 对应文件）。

**需要进一步扩大**：PERM-3/2 完成后，从 `PERMISSION_DECISION_DEF_ALLOWLIST` 移除旧入口并加负向自证；PERM-4 仍可增加“新工具授权调用绕过 `authorizeToolCall`”检查（需先确认所有调用形态）。

---

## 3.1 PERM-2a 核对结论（2027-01-01）

- `app/src/tools/ToolExecutor.ts#checkPermissions`：**合法**——工具自身 `checkPermissions` 只能收紧，随后仍经 `resolvePolicy(...)` 统一判定；`deny`/`ask` 分别拒绝/交回调用方，末尾 `allowed: true` 仅在两关通过后返回，不是独立放行链；
- `app/src/tools/pipeline/PipelineBuilder.ts`：`ctx.allowed: true` 是中间件管线上下文初始字段，不是权限决策，不应误判为权限桩；
- `app/src/acp/client-helpers.ts#resolvePermissionRequest`：ACP 协议的自动审批辅助判断，属外围协议/审批交互层；需在 PERM-2b/3 明确其与统一授权内核的边界（不应直接作为工具执行授权替代）；
- `packages/agent/src/agent/tool-policy/index.ts#evaluate`：sender owner/deny/allow 的工具策略层，属 domain policy；需明确作为 `AuthorizeRequest` 输入或保留为独立预过滤层，禁止与统一内核各判一套；
- 结论：目前未发现 ToolExecutor 绕过统一判定；PERM-2b/3 的迁移重点是 HTTP 文件入口、MCP `hasPermissionsToUseTool`、security 双 `PermissionManager`/ChannelPermission 与 ACP/tool-policy 边界。

## 4. 建议实施顺序（不碰活跃会话迭代文件优先）

1. **PERM-0（本文件）**：冻结上述调用面/边界；
2. **PERM-2a（可先做）**：核对 `ToolExecutor`/`PipelineBuilder`/`acp`/`tool-policy` 是否已最终委托统一内核，补齐“调用统一内核”的静态约束；
3. **PERM-3**：在会话迭代冻结窗口迁移 `security/PermissionManager` + `SecurityIntegration`，先做适配器/改名，再删除旧实现；
4. **PERM-2b**：HTTP 文件入口（`handler-utils` 及 4 个调用方）与 MCP 的 `hasPermissionsToUseTool` 统一到 `AuthorizeRequest`，同步 allowlist 缩减；
5. **PERM-4b / 规则文档**：每次迁移移除对应 allowlist 条目；补负向测试；更新 `tool-governance.md`/`architecture-compliance.md` 权限边界说明。

---

## 5. 未验证/风险

- `hasPermissionsToUseTool` 在 MCP 运行时实际调用链未逐行展开；需在 PERM-2b 前阅读 `packages/mcp` 真实调用与测试；
- `tool-policy/index.ts` 的 `allowed` 判定是否影响子代理工具权限需核对（可能为独立策略层）；
- `ToolExecutor`/`PipelineBuilder` 的 `allowed: true` 可能是管线本地结果而非授权判定，需按调用链确认后再收口，禁止误删；
- 本清单仅覆盖权限定义/入口，未对每个业务工具的 `requireApproval`/工具策略全量列举（后续由权限单例/门禁与测试覆盖）。
