# Liri 核心骨架逃逸清单 v0（只读审计，2027-01-01）

- 来源：本轮与用户关于「统一日志 / 可观测 / 目录管理 / 严禁双轨」及「状态机 / 配置与环境变量 / 权限」的讨论
- 性质：只读审计证据与候选清单；**不是最终定性，不代表已修复**
- 2027-01-02 进展：PERM-01 已 fail-closed（#2936）；PERM-02 security 同名类已改名 `SecurityPermissionView`（#2947），且 `SecurityIntegration` 已移除对其 `checkToolPermission` 的唯一生产调用（PERM-3）；MCP stdio 与 HTTP 文件入口均已改走统一授权链并补测试；`hasPermissionsToUseTool` 已删除（#2948）。
- 证据范围：当前仓库 `app/src`、`packages`、`client`、`scripts`、`.trae/rules`、`.trae/architecture`；只读 grep/源码阅读 + `lint:arch`
- 限制：
  - 关键词命中包含测试、只读诊断、合理边界适配器，**必须分类**，不能按命中数直接判违规；
  - 部分扫描输出被截断/命令受限（如 skip 正则、legacy env 扫描），已在 §7 标注未验证项；
  - 本清单只覆盖「状态机 / 配置与环境变量 / 权限 / 治理与遗留轨」四个横切面，不代表全仓审计已完成。

---

## 0. 一句话摘要

Liri 的多个核心骨架**存在统一模块与规则，但没有成为“绕过即失败”的结构约束**：硬门禁覆盖窄、基线与例外偏多、合理分层与多轨实现混在一起、存在已确认的危险逃逸点。维护成本高与这些逃逸面直接相关，而不是单纯“缺少文档”。

---

## 1. 状态机：MUST 规则存在，但硬门禁只覆盖窄形态

### 1.1 证据

- [architecture-compliance.md](../../.trae/rules/architecture-compliance.md) R09：
  - R09-001 要求有状态域使用 `state/engine/StateMachine`；R09-002 要求注册 `StateMachineRegistry`；
  - R09-006 硬门禁**只识别** `enum *Status/*State` 与 `*_STATUSES/*_STATES` 的 const/Set；
  - 规则原文承认：`type X = 'a' | 'b'` 与内联字面量不在门禁范围（“全仓逾 150 处”），且 Task/Connection 域待专项迁移；“只漏报、不误报”。
- `packages/infra/src/state/engine/stateMachineCatalog.ts`：约 31 个目录条目、33 个 sourceFile 引用、830 行；`verification` 区分 `runtime-import` 与 `source-read`。
- `scripts/state-machine-allowlist.json`：46 条显式豁免。
- `.trae/architecture/state-literal-baseline.json`：51 个文件、59 个 valueOwner 的状态字面量基线（只拦增量）。
- 生产源码中导出 `type *Status/*State` 或 `enum *Status/*State` 的声明：约 **206 条 / 187 个文件**（含 UI 展示态/局部派生状态，需分类）。
- `StateMachineRegistry` 的运行时注册在源码中仅见 `AppLifecycle`、`BackgroundTaskStateMachine`、`TaskStateMachine` 等少量引用（需按完整调用面复查）。

### 1.2 逃逸项（v0）

| ID | 逃逸面 | 分类 | 风险 |
|---|---|---|---|
| SM-01 | `type *State/*Status` 类型联合、内联字符串状态不被 R09-006 覆盖 | 门禁覆盖盲区（已确认） | 新状态域可合法手写状态、无转移表/无注册 |
| SM-02 | 46 条状态机豁免 + 状态字面量基线只增量不追溯 | 治理债务 | 存量继续存在，新代码可沿基线扩散 |
| SM-03 | Task/Connection 等域仍待迁移；`StateMachineRegistry` 生产注册少 | 骨架未落地（已确认） | 业务状态无法统一观测/对账/恢复 |
| SM-04 | `source-read` 条目仅有条目存在断言，无机器校验转换正确性 | 验证强度不足 | 目录与源码漂移难被自动发现 |

---

## 2. 配置与环境变量：入口多、直读多、旧别名未清

### 2.1 证据

- 直接 `process.env`：约 **234 个文件 / 582 处**（含测试；生产文件亦大量存在，如 `paths.ts` 79 处、`pyapp.ts` 24 处）。
- `configManager.env/get/set` 调用约 **932 处**。
- 配置相关模块/层包括：
  - `packages/infra/src/config/ConfigManager.ts`
  - `packages/infra/src/config/UnifiedConfigManager.ts`
  - `packages/infra/src/config/layers/ConfigLayersService.ts`（YAML bundles/profiles + `EnvVarResolver`）
  - `packages/infra/src/config/RuntimeConfigSnapshot.ts`
  - `app/src/workspace/LiriConfigManager.ts`（工作区 `.liri/` 配置）
  - `packages/infra/src/environment/environmentProfile.ts`（命令可用性快照，非同一职责）
  - featureFlags / `project_rules.md §1.4` 安全开关表
- `.trae/rules/project_rules.md` 安全开关表明确标注多个“legacy 别名：全仓无读取点”，例如 `PERMISSION_CHECKS`、`SANDBOX`、`BASH_APPROVED_REVALIDATE`。
- `packages/infra/src/environment/paths.ts` 存在历史环境变量/目录回退（`PYAPP_PROJECT_DIR` 旧名回退、`~/.liri` 迁移、`LIRI_HOME` 与 home 优先级），并记录过不同入口落到不同输出目录的历史问题。
- `project_rules.md §1.3` 仍写明“当前应用无正式用户，重构/迁移无需考虑向后兼容，旧类型/旧文件/旧接口可直接删除”；但运行时代码仍保留大量 legacy 别名/回退。

### 2.2 逃逸项（v0）

| ID | 逃逸面 | 分类 | 风险 |
|---|---|---|---|
| CFG-01 | 业务代码可任意直接读 `process.env`，无统一运行时配置入口门禁 | 结构缺失（已确认） | 默认值/优先级/热更新/测试隔离漂移 |
| CFG-02 | 多配置设施并存（ConfigManager / layers / snapshot / workspace config / featureFlags） | 部分合理分层 + 缺统一契约 | 同一 key 多解释路径，改一处漏一处 |
| CFG-03 | legacy 别名/死开关仍保留（`PERMISSION_CHECKS`、`SANDBOX`、`BASH_APPROVED_REVALIDATE` 等） | 遗留轨（已确认） | 配置误导、行为“开关失效” |
| CFG-04 | 运行时旧 env 回退/历史目录优先级（`PYAPP_PROJECT_DIR` 等） | 遗留轨（需逐项分类） | 同机不同入口读取不同配置/目录 |
| CFG-05 | 配置读取与 `paths.ts`/环境快照/工作区配置边界无显式 ownership | 分层边界模糊 | 需要改路径/默认值时跨模块耦合 |

> 说明：`ConfigLayersService`、`LiriConfigManager`、`environmentProfile` 属于不同职责层，不能简单判为“重复实现”；需先定义统一 runtime config contract，再决定保留哪些适配层。

---

## 3. 权限：工具链有单门，但系统级有并行授权面与死放行桩

### 3.1 证据

**正例（已有收敛）**：

- `packages/infra/src/permission/PermissionManager.ts` 的 `checkPermissionForTool` 与 `authorizeToolCall.ts` 是工具调用的统一授权链；
- `app/src/chat/services/permissionGate.ts` 从其抽出，注释明确 `authorizeToolCall` 为“唯一判定入口”；
- `scripts/lint-permission-single-source.ts` 已校验：危险/只读命令表唯一来源、`PermissionManager.getInstance()` 单例、审批可执行性、Bash deny 顺序、恒允许桩与决策定义白名单等（①–⑨）；
- MCP stdio 入口 `app/src/entrypoints/mcp.ts` 已改经 `handleMcpCallTool` → `executeMcpToolCall` → `ToolManager.executeTool` → `authorizeToolCall`（2027-01-02），不再直调 `tool.call`；
- HTTP 文件入口 `handler-utils.checkFilePathPermission` 已保留白名单/沙箱前置校验并委托 `authorizeToolCall`（2027-01-02 PERM-2b，`ask` fail-closed）。

**仍存在的并行/逃逸面**：

- `packages/infra/src/security/SecurityPermissionView.ts`（原 `security/PermissionManager.ts`，#2947 改名消歧）：只读同步视图/兼容查询（只同步主模块 deny 规则、默认 `allow`，无 ask/审批）；`SecurityIntegration.checkSecurity` 已移除对其 `checkToolPermission` 的唯一生产调用（PERM-3 2027-01-02），仅 `Security` 命令展示/测试兼容；
- HTTP 文件类入口（`file-upload-handlers`、`knowledge-handlers`、`memoryHandlersSupport`；`knowledgeDocHandlers` 已不存在）已改为 `await checkFilePathPermission`：`handler-utils.ts` 保留白名单/沙箱前置约束并委托 `authorizeToolCall`，不再自成 allow/deny 规则（PERM-2b 2027-01-02）；
- `app/src/tools/security/ToolPermissionManager.ts`：已退役兼容门面，`validatePermission` 已 fail-closed（#2936），`validatePermission` 零调用（`getConfig` 仍用于工具系统状态上报），待 #2963 删除；
- `hasPermissionsToUseTool` 已删除（#2948），`packages/infra/src/permission/permissions.ts` 现仅保留空权限上下文辅助；
- 调用面统计（保留 2027-01-01 只读基线，实施前需复核）：`PermissionManager.getInstance` 31 处/19 文件、`SandboxPermission` 122 处/34 文件、`checkFilePathPermission` 13 处/7 文件、`checkResourcePermission` 9 处/6 文件、`checkToolPermission` 10 处/7 文件；
- `ChannelPermission`、`TeamStore.hasPermission`、`SecurityManager.validatePath` 等属于通道/团队/计划/钩子等领域权限，和工具授权职责不同，但目前没有统一文档/接口边界说明。

### 3.2 逃逸项（v0）

| ID | 逃逸面 | 分类 | 风险 |
|---|---|---|---|
| PERM-01 | ✅ 已缓解：`ToolPermissionManager.validatePermission` 已 fail-closed（#2936），不再恒 `allowed:true` | 安全逃逸点（已修复） | 调用即拒绝；待 #2963 删除 |
| PERM-02 | ✅ 工具授权双轨已移除：`SecurityPermissionView` 已改名（#2947）且 `SecurityIntegration` 不再调用 `checkToolPermission`（PERM-3 2027-01-02）；只读同步视图保留待评估删除 | 双轨/分层模糊（基本收口） | 只读视图与 ChannelPermission 领域边界仍需最终归位 |
| PERM-03 | ✅ 入口已收敛：工具、MCP stdio、HTTP 文件入口均统一到 `authorizeToolCall`（HTTP 文件适配器保留白名单/沙箱前置约束，ask fail-closed） | 多入口授权（已统一内核） | 真实端到端跨入口一致性仍以单测覆盖为主 |
| PERM-04 | 🚧 已扩展：`lint-permission-single-source` 已覆盖 ①–⑨（含放行桩/决策定义白名单），仍不校验 md 引用与入口接线 | 门禁覆盖盲区（缩小） | 新建权限入口（非白名单定义）仍可能漏过；已补 MCP/HTTP/SecurityIntegration 回归测试 |
| PERM-05 | 领域权限（Channel/Team/Identity）与工具授权未显式分层 | 命名/边界风险 | 误把成员权限当工具授权，或遗漏租户边界 |

---

## 4. 治理、基线、例外与遗留轨

### 4.1 证据

- `.trae/architecture` 下 40+ 个 baseline/allowlist/exception 文件，主要包括：
  - `error-handling-baseline.json`：941 个文件登记（silent catch 基线）
  - `state-literal-baseline.json`：51 文件 / 59 valueOwner
  - `logger-name-baseline.json`：132 个名称
  - `hardcode-gate-baseline.json`：consts 192、endpoints 28、locale 6、evidence 10、consts-bare 84 等
  - `scripts/layer-exceptions.json`：描述记录 151 条分层例外
  - `scripts/state-machine-allowlist.json`：46 条状态机豁免
  - `scripts/tool-governance-exceptions.json`：当前 0/0（正例）
- 实跑 `lint:arch`：**错误 0 / 警告 3**（`ProjectStore` 自建 fileCache、`ContractViolationError extends Error`、`src/contracts/index.ts` barrel）；警告不阻断。
- 生产源码 `legacy/canary/shadow/fallback/deprecated` 命中约 **2292 行 / 540 个文件**。其中部分是合理内容（只读诊断 `SessionShadowScanner/Compare`、安全 `ShadowedRuleDetector`、模型 fallback），但迁移/旧存储代码也混在运行时目录（`LegacyMigrationBatch`、`FileSystemUnifiedStorage`、`sessionMessagesRead` 等），需按目录/命名空间隔离并分类。
- 正面机制：skip 登记门禁（`app/tests/gates/skipRegistry.test.ts`）已经存在；v0.5.0 会话双轨退场是正确方向，但 #2931–#2933 仍有 legacy `session.json`/存储兼容残留。

### 4.2 逃逸项（v0）

| ID | 逃逸面 | 分类 | 风险 |
|---|---|---|---|
| GOV-01 | 大量基线/豁免/警告替代硬阻断（骨架问题可长期存在） | 治理强度不足 | 维护成本持续、规则“形同建议” |
| GOV-02 | 迁移代码与运行时混放，没有可删除的独立命名空间 | 遗留轨 | 双读/fallback 容易回流，删除困难 |
| GOV-03 | 三套 core skeleton 的负向门禁不均衡（权限/配置/状态机各有盲区） | 结构缺口 | 新代码可绕过统一入口 |
| GOV-04 | `.trae/architecture` 基线文件多且随功能改动频繁（工作区常见 baseline 变更） | 过程噪声 | 评审难区分真实违规与基线刷新 |

---

## 5. 跨切面根因

1. **有 facade ≠ 单一事实源**：状态机、配置、权限都“有统一模块”，但没有强制所有入口经过它。
2. **门禁只覆盖“易识别形态”**：R09-006 只抓 enum/Set；权限 lint 只抓命令表/单例；基线与 warning 成为长期容错层。
3. **合理分层与多轨未区分**：配置层、工作区配置、权限域、诊断 shadow 本身可以保留；但没有明确的边界目录/接口/命名，导致无法用机械化规则判断“这是第二实现”。
4. **无官方用户的阶段仍保留向后兼容**：`project_rules §1.3` 已写明无需兼容，但代码仍有旧别名/回退，直接推高维护成本。
5. **迁移缺少“删除完成”定义**：以“新路径可用”为完成，而不是“旧路径删除 + fallback 测试移除”。

---

## 6. 建议的 0.5.0 前最小硬化切片

> 先封口、再全量；每项独立 spec，见 §8 文件索引。

1. **权限单一决策链（P0，安全优先）**
   - 清除/封死 `ToolPermissionManager` 放行桩；
   - 明确工具 / 文件 HTTP / MCP / 沙箱 / 通道 / 租户权限分层边界；
   - 统一决策 DTO/入口或明确适配器，消除两套同名 `PermissionManager` 的歧义；
   - 扩展负向门禁：第二决策入口、恒允许桩、绕过 adapter 必红。
2. **配置与环境变量单一入口（P1）**
   - 建立 typed runtime config schema + 唯一运行时 accessor；
   - 业务代码禁止直接 `process.env`（保留 bootstrap/路径/密钥等白名单）；
   - 删除死开关/旧别名/运行时 legacy env 回退，迁移逻辑移入独立迁移层；
   - 新增环境变量访问负向门禁与 key 完整性检查。
3. **状态机默认化与门禁扩展（P1）**
   - 扩展 R09-006 覆盖 `type *State/*Status` 声明，要求登记/豁免，先不误伤存量；
   - 迁移 Task/Connection 等运行态域，要求注册/转移函数/快照/审计；
   - 以基线 ratchet 燃烧存量，禁止新增未登记状态机/状态字面量。
4. **横向纪律（贯穿）**
   - 骨架规则 warning → error；例外带硬到期；迁移代码独立目录并定期删除；
   - 每个骨架变更配负向测试：第二实现/绕过入口/legacy fallback 必须失败；
   - 用 XLA Harness 做回归证据，不把验证工具并入运行时。

---

## 7. 未验证项与后续审计

- 权限各层（`security/`、`permission/`、HTTP、MCP、Channel、团队/租户）需要逐条调用链核对，确认哪些是合理分层、哪些是真正重复决策；
- 状态机 187 个状态声明文件需要分类（UI 派生状态、只读展示枚举、真正有状态域）；
- 配置生产代码 `process.env` 计数需排除测试后重算（本轮先记录含测试全量 234/582）；
- skip 计数扫描的正则受限，未完成精确统计（已知有 `skipRegistry` 门禁）；
- `lint:arch` 只跑了本次一次；其余 gate（`lint:infra`、`lint:permission-single-source`、`lint:state-literal-ratchet` 等）需在对应切片实现前逐项运行并记录基线；
- 未检查所有 `legacy/shadow/fallback` 命中，当前仅做风险面清单。

---

## 8. 三类硬化 spec 文件索引

- [权限单一决策链](core-skeleton-hardening-permission-20270101.md)
- [配置与环境变量单一入口](core-skeleton-hardening-config-env-20270101.md)
- [状态机默认化与门禁扩展](core-skeleton-hardening-state-machine-20270101.md)
- 关联：既有 [权限/安全规则](../../.trae/rules/tool-governance.md)、[架构合规规则](../../.trae/rules/architecture-compliance.md)、[项目规则](../../.trae/rules/project_rules.md)、[XLA 正确性优化](../../.trae/specs/session-correctness-optimization-from-xla-paper-20270101.md)（验证线独立）
