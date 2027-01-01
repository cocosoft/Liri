---
description: 工具 / 命令治理规则（审批-权限关系、三轴分档、逐工具隔离自证、ask 出口登记、拦截归因、声明枚举覆盖、治理声明与门禁）。适用于新增/修改工具、调整审批与权限判定、接入沙箱、编写工具治理门禁等任务。
---

# 工具 / 命令治理 / Tool & Command Governance

> 定位：工具/命令治理的**规则层**（判据、不变量、门禁）。
> 分析报告与真机盘点在 `dev_docs/**`（**非规则源**）：`dev_docs/20261126/工具与命令治理现状盘点-20261126.md`、`dev_docs/20261128/工具治理遗留任务修复方案-20261128.md`。
> 规则格式：`[TG-ID] [强制级别] 描述`。MUST（违反即拒绝）/ SHOULD（需登记理由）。

---

## TG01 审批 ↔ 权限的关系不变量（MUST）

| ID | 不变量 | 现状强制点 |
|---|---|---|
| R-1 | **deny 绝对优先**：任何 allow 面（规则 / 豁免 / 缓存 / 自主度 / 权限 hook `allow`）不得把 deny 变 allow | `modeHandlers` 的 deny 前置；`evaluateDenyForHookAllow`（hook allow 过安全地板+硬 deny）；`lint:permission-single-source` 判据⑦（bash 四道 deny 门早于白名单） |
| R-2 | **豁免只能 ask→allow**，不能 deny→*，也不能 allow→deny | `sandboxExemption` 只改 ask；`PermissionChecker` 风险默认档在 `undeclared` 分支参与（见 TG02 订正） |
| R-3 | **ask 只能进同一个 inbox、同一张卡** | 权限层 `submitAskToInbox` 与工具内 `submitToolApproval` 共用 `buildToolApprovalCard` + `findPendingApprovalId` |
| R-4 | **放行按范围从窄到宽叠加，且始终可撤**：once < session < task < always；always 可被 `/v1/permissions/approvals/pause` 暂停 | `approvalStages.ts`；`permission-handlers.ts` 的 pause 端点 |

**已知例外（如实，待裁定）**：`bypass` 档直接 allow（仅 killswitch / `PERMISSION_BYPASS_DISABLED` 可关）⇒ 「bypass 是否允许越过硬 deny」尚无成文结论。
**禁止**：新增任何"能越过 deny 的 allow 面"；确需放宽必须改本节 + 对应门禁断言。

### TG01.1 执行授权单一决策链与入口边界（MUST，2027-01-02）

| 入口 / 授权面 | 必须经过 | 边界与说明 |
|---|---|---|
| 工具执行（Chat / CLI / CoreAPI / 子代理 / 长程等） | `authorizeToolCall` → `checkPermissionForTool` → `decisionPipeline` | 唯一工具执行决策内核；`ask` 统一走 Inbox（有会话/审批通道时） |
| 权限 hook（`PermissionHookService`） | hook 先执行；其中 `allow` 仍经 `evaluateDenyForHookAllow` 过安全地板 + 硬 deny；`deny`/`ask` 原样短路 | `allow` 不得越过 deny（TG01 R-1）；`passthrough` 交回模式处理器 |
| 治理层（`GovernanceManager.canExecute` / `executeGovernanceCheck`） | 复用统一 `PermissionManager.checkPermission` 并补会话上下文 | `deny`/`ask` 均不放行（ask fail-closed，不当作 allow）；测试见 `app/tests/governance/governanceAskFailClosed.test.ts` |
| MCP stdio（`app/src/entrypoints/mcp.ts`） | `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall` | 不直调 `tool.call`；无会话上下文 `ask` 不建卡且 fail-closed，文案如实说明未提交审批卡 |
| HTTP 文件入口（`packages/infra/src/permission/httpFileAccessAdapter.ts` `checkFilePathPermission`） | 白名单/沙箱前置约束 → `authorizeToolCall`（`READ_FILE→file_read`、`WRITE_FILE→file_write`） | 文件边界 adapter 已迁入统一权限包（`handler-utils` 仅薄转发）；非文件权限/`ask` fail-closed；原因为结构化 `{ allowed, reason }` 供 403 如实归因 |
| 安全模块（`SecurityIntegration.checkSecurity`） | 仅命令安全分析 + 沙箱要求；原 `SecurityPermissionView` 及规则注入端口已按 PERM-3 删除（2027-01-02） | 不再保留第二套权限视图/判定；`_toolName/_input` 仅 API 兼容 |
| 领域权限（`ChannelPermission` / `TeamStore` / `SecurityManager.validatePath` 等） | 各自 domain API | 不是工具执行授权的替代；`ChannelPermission` 使用领域专用名 `checkChannelResourcePermission`/`checkChannelToolPermission`，布尔辅助仅 `always_allow` 放行、未实现中继 fail-closed；若用于决定是否可执行工具/动作，必须把结果作为 `AuthorizeRequest` 输入交给统一内核 |

`lint:permission-single-source` 的 `PERMISSION_DECISION_DEF_ALLOWLIST` 只登记已验证的领域/过渡面（当前为空：无任何非内核权限决策入口豁免）；HTTP 文件 adapter 已迁入统一权限包，`ChannelPermission` 已改领域专用名 `checkChannelResourcePermission` / `checkChannelToolPermission`（不再命中执行授权决策名清单）；旧 `ToolPermissionManager` 已按 #2963 删除（2027-01-02），状态由统一 `PermissionManager` 提供。

---

## TG02 权限分档：三轴模型（MUST）

新增/修改任一"放行/询问"判定前，必须明确它属于哪一轴，**不得混用**：

| 轴 | 取值 | 作用范围 | 事实源 |
|---|---|---|---|
| A. 权限模式 `PermissionMode` | `default` / `plan` / `dontAsk` / `auto` / `bypass` | 进程/会话级，决定判定链走哪个处理器 | `PermissionMode.ts`、`decisionPipeline.ts` |
| B. 会话审批模式 `approvalMode` | `ask` / `auto-local` | 会话级，只影响 `WRITE_LOCAL` 的工作区内写 | `PermissionChecker.ts` |
| C. 自主度 `autonomy` | 含 `demand` | 会话级；demand 下非危险 ask 降级 allow、危险命令走 `demandHardDeny` | `autonomyPermission.ts`、`demandHardDeny.ts` |
| D. 长程放宽 `policyContext.autoApproved` | `true` / `false` | **单次调用**（`work_mode=do` 注入），只跳过 ask 级闸 | `tasks/lro/toolAuthorization.ts` |

**判定顺序（自上而下，后者不可推翻前者）**：显式 deny 规则 → 显式 ask 规则 → 显式 allow 规则 → 安全白名单 → 语义护栏 → 默认行为。
**默认行为**：`default` 档当前为「无规则即 allow」（`PERMISSION_DEFAULT_BEHAVIOR` 可改 deny），且 `riskClass` **不参与**该判定 —— 这是已知结构性缺口，改动需按 TG09 的"自证"路径走，不得直接加宽/收窄。

> **订正（2026-12-13，真机取证）**：`riskClass` **确实参与**「未声明」分支 ——
> `resolveRiskClass()` 落 `UNDECLARED` 时判定为 **ask**（`PermissionChecker` 风险默认档）。
> 同一日补上**运行期注册工具**的声明通道：模块治理表 → `runtimeToolMeta` →
> `runtimeToolRiskBridge` → `resolveRiskClass()`。此前 `media_*` 不在 `TOOL_EFFECTS`
> 也无实例声明 ⇒ 只读的 `media_info` / `media_qr_decode` 每次调用都进 Inbox
> （本仓实测）。现口径：治理表 `read` ⇒ 免问、`write` ⇒ 仍询问、**未登记 ⇒ 仍 `undeclared` 询问**（fail-closed）。

---

## TG03 逐工具隔离自证（MUST）

- 「免审批」只能拿「**执行期确实被隔离**」来换：`sandboxCoversAsk` 的判据必须与执行门控**同源**（`isShellWriteIsolationEffective()`），且不可用时 **fail-closed 拒绝执行**（`approvalSkipped` 语义，见 `bashLandlockExec` / `powershellWindowsSandbox`）。
- **禁止**「声明了 `sandboxLevel='execution'` 就当作已隔离」。新增执行类工具必须二选一：
  1. 真接平台隔离（写隔离/容器），并按同源判据自证；
  2. 保持弹卡（`requireApproval` 或风险档 ask），不得出现"既不弹卡也不隔离"的第三种状态。
- 当前自证面：`bash` / `powershell`（工具内方法）；`notebook` / `repl` 已接平台写隔离（SG-1），但**尚未上提为契约能力位**（如实边界）。

---

## TG04 ask 出口必须接终局预检并登记（MUST）

- 新增 `requireApproval: true` 出口 ⇒ 必须接 `checkApprovalWouldBeBlocked`（批准后真能执行）**或**登记"豁免 + 理由"（如纯本地写、批准后不会被硬拦截否决）。
- 登记表：`scripts/lint-permission-single-source.ts` 的 `ASK_SITE_PREFLIGHT`（接预检）与
  `ASK_SITE_EXEMPTIONS`（豁免 + 理由）。
- **覆盖已全仓化**（2026-11-28）：扫描面为全部源文件（注释里提及不算）；当前 2 处接 bash 预检、
  5 处登记为豁免（powershell 自有安全链；media 删除 / knowledge 写为纯本地写，批准后无第二道硬拦截）。

---

## TG05 工具内安全拦截必须如实归因执行结果（MUST）

- **禁止**把被沙箱拒绝的操作返回 `success=true`：模型/用户会基于假事实继续（与 CS04 同类危害）。
- 判据（bash / powershell **同源**）：`isWriteDeniedWithZeroExit` —— 非只读命令 + `exitCode===0` + Windows Low IL + stderr 命中拒绝访问 ⇒ 按失败归因 `［sandbox_denied: write］`。
- 背景：写隔离拒绝只体现在 **stderr**，而退出码由 shell / `pwsh` 的**最后一条语句**决定（`… | Out-Null; "ok"` 会把失败洗成 0）。
- 只读命令**不得**据此改判（Windows 普通权限报错会误伤）。

---

## TG06 声明枚举 ⊂ 已实现分支（MUST）

- 参数 `enum` 是**能力声明**：每个取值必须在同文件有 `case` / `===` / `includes` 分支；无分支的取值会"吸引"模型做白跑调用。
- 门禁：`lint:tool-enum-coverage`（棘轮：存量收编基线 `.trae/architecture/tool-enum-coverage-baseline.json`，只拦增量）。
- 实现确实不可用（依赖缺失 / 委托 sidecar）⇒ **从 enum 摘掉**，而不是保留声明 + 返回桩成功；旧调用可保留 fail-closed 分支（如 `pdf` 的 `extract` / `info`、`monitor` 的 `disk` / `network`）。

---

## TG07 工具治理声明（MUST）

| 工具来源 | 必须声明 | 强制点 |
|---|---|---|
| 内建（`ToolFactory`） | `TOOL_EFFECTS` 条目 + `riskClass` + `outputJsonSchema` | `Record<ToolName,…>` 编译期穷举；`lint:tool-risk` / `lint:tool-schema` |
| 模块（`MediaModule` 等） | 风险/效果声明 + 台账登记 | **当前仅测试内台账**（`moduleToolLedger.test.ts`）⇒ 纳入 `TOOL_EFFECTS` 与治理矩阵是待办（方案 S3） |
| 插件 / MCP | 不得用 `isReadOnly` 自报换取自动放行；未声明 ⇒ `undeclared`（ask）；**与已注册工具同名 ⇒ 放弃注册**（保留内建，`shadowedByBuiltin` 审计） | `lint:tool-risk` 一致性判据；`McpToolWrapper` / `ToolDefinitionAdapter`；`PluginAPI.tools.registerTool` 撞名闸 |

新增工具必须同批更新：治理矩阵（`gen:tool-governance`）、影子工具处置（`shadowToolDispositions`）、可见性报表口径。

---

## TG08 规则生效面三级（MUST，细则见 `architecture.md §1.4.1`）

| 形态 | 生效面 |
|---|---|
| **工具级**（无 `contentPattern` / 无指纹） | 整工具 |
| **内容级**（有 `contentPattern`） | **全工具**：命令类按 `command` 原文，其余按参数 JSON |
| **指纹级**（有 `inputFingerprint`） | 仅该参数组合 |

`simulate` 与真实执行必须**同源**：同一 `PermissionManager` 实例、同一 `ruleContext`、同一候选集；响应带 `consistentWithExecution`。任何"预检说 deny、执行却 allow"都属缺陷。

---

## TG09 沙箱姿态与边界必须如实声明（SHOULD）

- 写隔离**只约束写**：读与网络不受限（`sandboxExemption.ts`、`shellWriteIsolation.ts` 已写明）；不得据"已隔离"宣称只读/出网安全。
- 免审批路径必须 fail-closed：`approvalSkipped=true` 时沙箱不可用 ⇒ 拒绝执行（不得降级 plain 裸跑）。
- `failClosed` 自 **2026-11-29（S7-b）** 起新装默认 `true`（初始化失败即拒绝）；`GovernanceManager.enforceSandbox` 仍默认 `false` —— 这是**当前事实**，设置页/状态面必须如实标注，不得让用户误以为已生效。
- 命令登记表（`CommandRegistry`）的覆盖是「沙箱可覆盖 ⇒ 免审批」的**前置条件**：
  Windows 内建 / 解释器 / 权限 / 服务 / 下载类已登记（S8-c-1，2026-11-28）；
  `bash.sandboxCoversAsk` 已接入 `isBaseCommandRegistered`（S8-c-2）——**未登记**的基命令
  （含 `./x` 脚本）不再因"写隔离"免审批（弹卡，不是拒绝）；`needs-confirmation`
  （解释器/删除类）保持既有口径，不额外弹卡。

---

## 门禁清单（工具/命令治理）

| 门禁 | 断言 | 覆盖边界（如实） |
|---|---|---|
| `lint:tool-governance` | 治理矩阵逐字节 + `tool.execute(` 直调台账登记 | 只实例化内建工厂（71） |
| `lint:tool-risk` | 声明 read 但 `isReadOnly()===false` ⇒ 红；`undeclared` 棘轮；**运行期治理表逐项解析可达**（经 `runtimeToolMeta` → 权限层） | 内建工厂 80 + 模块治理表 26（media 15 / calendar 4 / mail 1 / office 2 / workflow 1 / 本地查询 3〔短路工具，2026-12-13 起纳入〕） |
| `lint:tool-schema` | 新工具必须声明能力/风险（存量 WARN 棘轮） | 同上 |
| `lint:tool-enum-coverage` | 参数 enum 取值 ⊂ 同文件分支（棘轮） | 扫描面同 `lint:tool-schema` |
| `lint:tool-interception-reasons` | 拦截 reason 码双向对账 | shell 域：bash `commandGateRegistry` + powershell `powerShellGateRegistry` 各自对账（含"源码不得裸写拦截码"） |
| `lint:shadow-tools` | 声明面 − 生效面 = 影子工具必须登记处置 | — |
| `lint:permission-single-source` | 危险表/只读目录单一源；ask 出口登记（预检或豁免+理由）；运行时实例唯一；deny 先于 allowlist | ask 登记已全仓化（仅认代码、注释不算） |
| `lint:command-coverage` | 命令语义分类只减不增 | 不校验"危险族是否登记" |
| `lint:orphan-gates` | 每个门禁脚本必须有执行面或登记为手动 | — |

**门禁全绿 ≠ 治理完成**：上述门禁只校验"声明齐全 / 台账不漂移"，不校验运行期语义（假成功、桩实现、默认放行等需测试或真机）。

---

## 变更记录

| 日期 | 内容 |
|---|---|
| 2026-11-28 | 初版：把 11-26 真机盘点中的**已成立判据**与**已有门禁**收敛为规则；结构性缺口（default 放行、MCP 启动审批、failClosed 默认）以"如实边界/待办"登记，未擅自定标准 |
