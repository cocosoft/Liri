# 死码与未接线项 · 可裁定清单（2026-10-07）

> **状态**：✅ **2026-11-18 完成复核与裁定**（A 组已执行删除；B/C 维持）——见 §8 / §9；**2026-11-19 重扫清单漂移（§8.2）**：无新增待裁定项，UW-6 已按裁定 ① 收口（`@deprecated` + 观察期）。历史登记口径见 §1–§7。
> **来源**：本次会话「已登记未修」项 —— 回仓取证后汇总为一张**可逐项拍板**的清单
> **口径**：每项给 **① 证据（file:line + grep 读数）· ② 影响 · ③ 建议处置 · ④ 备选 · ⑤ 触发条件**；裁定后按 §4 批量执行
> **关联**：`dev_docs/error_repairs/预存错误与待处理问题.md`（SPI-1 / MEM-1 / BR 类）· `dev_docs/任务计划-20261004.md` §24.4-R11-4
> **⚠️ 取证口径（本清单特有）**：核"零消费者"时 **grep 必须覆盖 `app/tests`** —— 首轮仅在 `app/src` 核验时，`VOICE_INPUT_DESCRIPTION` 被判"死码"，实际**被测试引用**（`tests/voice/VoiceInputTool.test.ts:100/193`）⇒ 已据此修订下表。

---

## §1 DC —— 死码（零消费者）

### DC-1 `prompt.ts` 族：**35 个文件，32 个零引用**

**证据**
- `app/src/tools/**` 共 **35** 个 `prompt.ts`（`Glob` 实测）。
- 全 `app/src` 对 `prompt` 模块的引用**仅 8 行**（grep `from '…/prompt'` + `from './prompt'`）：`compaction/*`（3，无关域）· `buddy/index.ts`（1，无关域）· **`tools/GrepTool/GrepTool.ts:28`（活）** · **`tools/index.ts:167/171/175`（`GrepTool`/`FileWriteTool`/`FileEditTool` 桶再导出）**。
- ⇒ **32 个 `prompt.ts` 无任何引用**（含 `AgentTool` / `WebSearchTool` / `WebFetchTool` / `PlanTool` / `PowerShellTool` / `TaskOutputTool` / `SkillTool` / 各 MCP / Team* / Voice* / Chronos / Config / Monitor / LSP / Time / Sleep / TodoWrite / Tungsten / SubscribePR / PushNotification / Enter|ExitWorktree / CodeAnalysis / Browser / Brief / ListPeers / SaveConversation / SendMessage …）。

**影响**：约 32 文件为**未接线的半成品骨架**（每文件 1 个 `*_TOOL_PROMPT` 常量）；随文件增长持续误导（本会话"批次 1–6"曾按清单逐个翻译其中的常量，属**无效功**）。

**建议处置**：**删除 32 个未引用文件**（保留 `GrepTool`/`FileWriteTool`/`FileEditTool` 三个）。
**备选**：**接线** —— 若产品要"每工具一段 LLM 指令面"，本族即其骨架，应改为**接线 + 逐工具补齐 + 纳入注入清单**（勿删）。
**触发条件**：无（可直接裁定）；若选"接线"则须另立 spec（含注入位置与 token 预算评估）。

---

### DC-2 `ToolDef.prompt` 契约字段无读取点

**证据**：`utils/toolContract/Tool.ts:578` `prompt?: string | (() => string);`；`app/src/tools` 内 `\.prompt` 命中**全为** `input.prompt` / `params.prompt`（AgentTool / BrowserVision / Cron* / ImageAnalysis 等，属**入参**），**无一处**读取 `ToolDef.prompt`。
**口径**：字段可能经对象展开（`{...tool}`）传递 ⇒ 本结论为**下界**（未发现显式读取点）。
**影响**：与 DC-1 **同族根因**（"工具有 LLM 提示面"的设计未落地）。
**建议处置**：**随 DC-1 一并处置**（删字段，或接线后以 DC-1 常量填充）。
**触发条件**：同 DC-1。

---

### DC-3 零散死常量（逐个已核，**不属 `prompt.ts`**）

| # | 常量 | 位置 | 读数 |
|---|---|---|---|
| a | `AGENT_DESCRIPTION` | `tools/AgentTool/constants.ts` | **已于 2026-11-18 删除**（零引用，含 tests） |
| b | `SKILL_DESCRIPTION` | `tools/SkillTool/constants.ts` | **已于 2026-11-18 删除** |
| c | `TASK_OUTPUT_TOOL_DESCRIPTION` | `tools/TaskOutputTool/constants.ts` | **已于 2026-11-18 删除** |
| d | `VOICE_OUTPUT_DESCRIPTION` | `tools/VoiceOutputTool/constants.ts` | **已于 2026-11-18 删除** |
| e | `VOICE_INPUT_DESCRIPTION` | `tools/VoiceInputTool/constants.ts:6` | ⚠️ **非死码** —— 被 `tests/voice/VoiceInputTool.test.ts:100/193` 引用（**保留**，或删时同批改测试） |

**建议处置**：a–d **已删除**；e **保留**。
**触发条件**：无。

---

### DC-4 `ErrorTypes` SPI 标识符无实现

**证据**：`core/spi/ErrorTypes.ts:12` `ERROR_SERVICE_ID = 'core.spi.IErrorService'`；再导出 2 处（`core/spi/index.ts:34`、`core/index.ts:132`）；**全仓无 `IErrorService` 类型/接口**、**无 `register/resolve` 代理**（grep `IErrorService` 仅命中该字符串字面量）。
**影响**：错误能力已由 `core/errors.ts`（`AppError`/`ErrorCategory`/`ErrorSeverity` 转出）+ `handleError` 承担 ⇒ 该 ID 为**残留**（`core/spi/README.md:34` 已如实标注"0 消费"）。
**建议处置**：**删除 ID + 两处再导出**，并同步 `core/spi/README.md`。
**备选**：保留为"预留端口"（须在 README 注明用途与触发条件）。
**触发条件**：无。

---

### DC-5 `MemoryTypeClassifier.ts` 整文件零消费者（含 MEM-1）—— ✅ **已于 2026-11-18 删除**

**证据（原始）**：`memory/MemoryTypeClassifier.ts` 在**全 `app/`**（src + tests）grep 仅命中**自身头注释**（`:2`）⇒ 文件与 `classifyMemoryType()`（`:71`）**均无消费者**。
**2026-11-18 复核**：文件已随物理包化迁至 `packages/infra/src/memory/MemoryTypeClassifier.ts`，仍零引用、且未从 `memory/index.ts` 导出 ⇒ 按 CD01–CD04 复核后删除（`typecheck` 0 错、`tests/tools` + `tests/memory` 1787 pass）。
**影响**：MEM-1 原记为"英文正则 + 中文记忆 ⇒ 分类恒 `project`"；实测该分类器**根本未被调用**。
**建议处置**：**删除整文件**。
**备选**：**接线** —— 但按 **CS02**，正解是"记忆**写入时显式标注 `type`**"，而非事后按正文正则猜测 ⇒ **不建议接线**。
**触发条件**：若记忆体系明确需要类型标注，走"写入时显式标注"新方案。

---

## §2 UW —— 未接线（能力在仓但无消费）

### UW-1 `additionalDirectories` → `additionalWorkingDirectories` 整体未接线

**证据**：两种形状**均无读取方** —— `permission/permissions.ts:17`（`string[]`，`:27` 初始化为 `[]`）· `utils/toolContract/PermissionContext.ts:47`（`Map<string, AdditionalWorkingDirectory>`，`:101` 初始化为 `new Map()`）；仅 `permissionsLoader.ts:54-59` **写入**（本会话接线），**无任何读取**。
**影响**：settings 的 `permissions.additionalDirectories` 会被装载但**不产生任何效果**（"额外允许目录"能力空缺）。
**建议处置**：**保留登记**（`preAccess`/路径判定接线属**安全姿态变更** —— 放宽目录约束，须显式裁定 + 灰度）。
**备选**：接线（在文件系统判定处消费该字段；且需先统一两种形状）。
**触发条件**：出现"需在项目根外读写、且用户已显式声明目录"的真实诉求。

### UW-2 settings 权限无灰度开关

**证据**：本会话已接线 `PermissionManager` ← `loadAllPermissionSettings()`，但**无 feature flag**（回退 = revert `c041d3652`）。
**影响**：即刻影响 **0**（本仓 `app/settings.json` 与 `~/.pyapp/settings.json` 实测**均无 `permissions` 段**）。
**建议处置**：**保留现状**（无 flag）。
**备选**：补 `FEATURE_PERMISSION_SETTINGS` 并按 **R07-2** 同步安全开关清单（11 → 12）+ 断言表。
**触发条件**：首次出现真实用户写入 `permissions` 段时。

### UW-3 协作编排统一层端口 `ICollaborationPort`（**仅建层，无消费方**）

**证据**：`core/spi/CollaborationService.ts`（2026-10-07 新增，规格 `.trae/specs/collaboration-orchestration-port.md`，范围 A 薄端口）；
适配器 `agent/orchestration/{Swarm,Scheduler,Remote}ChannelAdapter`（仅形状搬运，构造注入引擎 / executor）；
装配点 `entrypoints/spiWiring.ts`（**只注册"能力自述"**——当前无引擎 / executor 提供方 ⇒ `listChannels() = []`）。
全 `app/`（src + tests）除端口本身、适配器与其用例 `tests/agent/orchestration/collaborationPort.test.ts` 外**无生产消费方**。

**影响**：零（`listChannels() → []`、`dispatch() → null`，与未注册代理同形）—— 属**预留端口**（先例 `MemoryHookDispatcher`，**勿视为既有能力**）。

**建议处置**：**保留登记**（用户 2026-10-07 裁定「需要统一层」并按 A 立项，**明确接受**与 G4「≥1 真实消费方」门槛的张力）。
**备选**：若不接线则删除端口 + 3 适配器 + 装配块 + 用例（回退成本低：三路引擎**零改动**）。
**触发条件**（任一成立即接线）：① 工具入参面（如 `agent(tasks[], topology, delegate)`）；② 前端编排 / 拓扑选择器（与 PC-6 同源）；③ 计划步骤（PDL 按步指定拓扑 / 委派）。

### UW-4 `flows/FlowEngine.ts` 未见生产消费者（**2026-10-13 登记**，对齐编排方案 §4 阶段 0）

**证据**：`app/src/flows/FlowEngine.ts` 全仓命中仅 3 处 —— 自身、barrel `app/src/flows/index.ts:24`（仅转出）、旧 spec `.trae/specs/layer-inversion-service-app-app-ui.md:159`（备注"疑似零消费"）；`app/src` 内 `grep flowEngine|@modules/flows|../flows` **无任何外部 import / 调用点**。
**影响**：零（无运行时接入点；`flows` 模块对外不可达）。
**建议处置**：**只登记不删**（CD07：关键模块不得以"静态零引用"为删据；编排/流程域后续可能由其承载）。
**备选**：若不接线，按 CD05（先摘入口 → 观察 → 再删）+ CD06（独立提交 + 回滚路径）单独处理。
**触发条件**：编排域落地"流程引擎"承载（PDL / 工作流步骤执行）时**接线**；或明确废弃时按 CD05/CD06 摘除。
**处置结果（2026-12-26）**：工作流编排已统一收口到 `packages/workflow` seam，`flows` 明确废弃 ⇒ 已按 CD05 摘除模块注册入口（并跑模块相关测试确认无消费者）→ 删除 `app/src/flows/**` 与 `modules-to-layers.json` 映射；本条闭环。

### UW-5 轨 B 常驻 LSP `app/src/lsp/**`：**动态可发现但当前不可达**（**2026-10-13 登记**，对齐侧车化 S0）

> **2026-10-31 状态更新（S6 前置已完成，观察期开始）**：工具面校验已下沉到
> `tools/lsp/validation.ts`，并摘掉 3 个运行时/构建入口（`generatedLazyLoaders`、`ImportManager` 别名、
> `build-variant` 的 `BASE_LAZY_LOADERS`）⇒ 轨 B 现为**零静态消费者、零外部动态导入**（见
> `tool-sidecar-isolation.md §13.6`）。**实现仍未删**（S6 本体，待观察期后按 CD06 独立提交）。
> 复查口径：`@modules/lsp` 仅剩 `app/tsconfig.json` 路径别名 + 3 处注释；`import('…lsp…')` 只出现在
> `app/src/lsp/` 自身。
>
> **2026-11-02 观察期复核（CD01–CD04，结论：延长观察、不删）**：代码面仍零消费者；四个入口
> （`generatedLazyLoaders` / `build-variant` 的 `BASE_LAZY_LOADERS` / `ImportManager` 别名 /
> `LazyModuleStrategy` 的 lsp 条目）均已无 loader thunk。**但发现 1 处测试消费者** ——
> `tests/performance/benchmark.test.ts:12` 相对导入 `LSPServerConfigRegistry` ⇒ 删除前置未满足。
> 下次复核的删除清单与顺序见 `tool-sidecar-isolation.md §13.7`。
>
> **2026-11-18 收口（S6，结论：已删除）**：先摘最后两处**测试**消费者
> （`benchmark.test.ts` 的注册表基准块、`spawnCwdGuard.test.ts` 的 LSPClient 用例）⇒
> CD01–CD04 全清（`@modules/lsp` 0 导入、懒加载表无 lsp、`requestOnDemandModule` 全仓零调用）⇒
> 按 CD06 独立提交删除 `app/src/lsp/**`（14 文件）+ `tsconfig` 别名 + eslint 覆写。
> 被删清单与回滚方式见 `tool-sidecar-isolation.md §13.8`（`git revert` 该提交即可复原）。

**证据（CD01/CD02 专项）**：静态引用近零 —— `@modules/lsp` 全仓仅 4 处（`tools/lsp/LSPToolIntegration.ts:15` 取校验函数、`app/tsconfig.json:38-39` 路径别名、`modules/ImportManager.ts:107` 别名映射、`tests/tools/lspRequestTimeout.test.ts:37` 注释），且 `createLSPToolIntegration` 在 `tools/lsp/**` 外**无消费者**。**但存在字面量动态 thunk**：`core/LazyModuleStrategy.ts:364` 的 `lsp: () => import('../lsp/index.js')`（模块声明 `ON_DEMAND`，`:149-153`）；触发链 `ModuleInitializer.requestOnDemandModule()`（`:410-427`；`:402-405` 已登记 G-C5）**全仓零调用**，且 `lsp` 被 `getDeferredModuleIds` 排除（`:403-412`）。
**影响**：零（当前无运行时接入路径）；但属 **CD01/CD02 盲区命中** —— "静态看不见动态" ⇒ **不得**以"静态零引用"为删据。
**建议处置**：**只登记不删**（CD07：关键模块白名单；LSP 为侧车化 P1 靶点，后续可能正是要收敛/接线它）。
**备选**：若最终判定废弃，按 CD05（先摘入口→观察→再删）+ CD06（独立提交 + 回滚）单独处理。
**触发条件**：① 侧车化 S2（双轨收敛）落地时；② 真要启用 `requestOnDemandModule` 路径（届时需先实证运行时可达性：埋点 `requestOnDemandModule`/`requestModule`，或 `FEATURE_LSP=true` 后调 `lsp` 工具观察 `import('../lsp/index.js')` 是否求值）。

### UW-6 统一危险命令规则表 `ALL_UNIFIED_RULES`（37 条）：**只被测试引用**（**2026-10-30 登记**，外部建议 #3 取证时发现）

**证据（CD01–CD03 专项）**：`security/patterns/dangerousCommands.ts:386` 的 `ALL_UNIFIED_RULES`
（= `DELETION/FORMAT/PRIVILEGE/SYSTEM/INJECTION/COMPOSITE_COMMAND_RULES`，37 条）**唯一**生产入口是
`permission/PermissionPolicies.ts:188` 的 `checkDangerousCommand`，而它只被同文件 `:375`
`PermissionPolicyManager.checkCommandPermission` 调用；后者全仓**零调用**（仅 `permission/index.ts:138` 再导出）。
⇒ 该表当前**只在测试**（`tests/security/dangerousCommandRuleSamples.test.ts`）中被遍历，**不参与任何运行时判定**。

**真正的运行时防护在哪**（同一风险面，已接线）：`security/BashSecurityAnalyzer`（bash）、
`tools/PowerShellTool/PowerShellTool.ts` 的 `PowerShellSecurityAnalyzer`（PowerShell，含 `-EncodedCommand` fail-closed）、
`sandbox/SandboxSecurityChecker.checkDangerousCommands`（token 级危险词）、`permission/classifiers/injection-rules.ts`。

**影响**：零（不构成"防护缺失"，但会误导后来者以为改这张表就能生效 —— 2026-10-30 曾据此误加规则，已撤回）。
**建议处置**：**只登记，不接线、不删除**（CD07 口径：安全域不以"静态零引用"为删据）。
**备选**：① 若要接线，须先评估与上述四条链的**重复命中与误拒**（同一条命令被多处 ask/deny 的用户体验），并补负向对照用例；
② 若要清理，按 CD05（先摘入口 → 观察 → 再删）+ CD06（独立提交 + 回滚）执行，且**同批**迁移测试样例到实际生效的链。
**触发条件**：① 决定收敛"多套危险命令规则"为一套时（此时它是候选真源）；② 有人新增规则到该表却未生效时（回归信号）。

> **2026-11-19 收口（用户裁定 ①：`@deprecated` + `emitWarning` 观察期）**：复核 `PermissionPolicyManager`
> 四类 `check*`（命令 / 文件 / 网络 / 进程）—— 生产侧**均为零调用**，仅由 `packages/infra/src/permission/index.ts:170-177`
> 再导出；`@openliri/infra/permission` 是全仓 **40+ 处生产导入**的公开面，且 `checkCommandPermission` 是
> 37 条 `ALL_UNIFIED_RULES` 的**唯一生产入口**。按 **CD07**（权限属关键模块，不得以静态零引用为删据）⇒ 进入观察期：
> - 类与四个 `check*` 均标 `@deprecated`；调用时发**一次** `DeprecationWarning`
>   （code `LIRI_DEPRECATED_PERMISSION_POLICY_MANAGER`，每进程一次；零调用 ⇒ 不产生任何噪音）；
> - **到期复核（下一发布周期 · v0.5 末）**：若"收敛多套危险命令判据"已立项 ⇒ 接线并撤销 deprecated；
>   否则按 CD05（先摘 `permission/index.ts` 导出入口）+ CD06（独立提交 + `git revert` 可复原）删除，
>   并**同批**把 `dangerousCommandRuleSamples.test.ts` 的规则样例迁到实际生效链；
> - 回归：`app/tests/permission/permissionPolicyManagerDeprecation.test.ts`（3 例：告警一次 / 每进程一次 / 未调用不告警）。

---

## §3 BR —— 品牌残留（已裁定/已在册，列出以免重复登记）

| # | 项 | 证据 | 裁定 |
|---|---|---|---|
| BR-1 | `CLAUDE.md` **兼容读取族**（4 文件 10 处） | `context/ContextManager.ts:171` · `context/UserContextService.ts:92/97` · `memory/memdir/MemdirService.ts:34/38/219/234/238/264` · `security/injection/ContextFileScanner.ts:42` | **维持**（读取用户既有文件；且已优先 `Liri.md`）· ✅ **2026-11-19 已收口**：`MemdirService` 的用户级文件（本仓自有布局）改读 `~/.pyapp/Liri.md`，`Liri.md` 缺失时**回退**读旧名 `CLAUDE.md`（既有用户零迁移、零丢失；两者并存只读新名）——回归 `app/tests/memory/memdirUserFile.test.ts`（4 例）；项目根 `CLAUDE.md` 属用户既有文件，维持不改 |
| BR-2 | `CLAUDE_GUIDANCE` | `ai/prompts/ModelGuidance.ts:76` + **消费 `:178`**（按 provider `anthropic` 映射） | **维持**（2026-09-26 已裁定合法；有真实消费者） |
| BR-3 | `~/.claude/local/claude` | `diagnostics/DiagnosticService.ts:397/403` | **维持**（外部 Claude CLI 的**真实安装路径**，用于检测外部工具） |

---

## §4 建议的执行顺序（裁定后按批执行，每批独立提交）

| 批次 | 内容 | 风险 | 预期待验证 |
|---|---|---|---|
| **P0** | **DC-4**（删 SPI 残留）→ **DC-5**（删分类器）→ **DC-3 a–d**（删 4 常量） | 极低（纯删死码） | `typecheck` 0 · `eslint` 0 · 全量测试 **基线不变（4878 pass）** · `lint:size` 改善 |
| **P1** | **DC-1 + DC-2**（删 32 个 `prompt.ts` + 视裁定删/接线 `ToolDef.prompt`） | 低（但**面大**：32 文件；建议单独提交） | 同上；**若 `typecheck` 报错 ⇒ 存在动态引用，立即回退该文件并列入 DC-1 例外** |
| **P2** | **UW-1**（接线 or 明确关闭）· **UW-2**（flag） | 中（**安全姿态**，须灰度） | 需先裁定；接线须补用例 |
| **P3** | **BR-1 余项**：`~/.pyapp/CLAUDE.md` → `~/.pyapp/Liri.md`（含**迁移**既有用户文件 + 后备读取） | 中（涉用户数据） | 需产品裁定；迁移须幂等 + 保留后备读取 |

---

## §5 与既有规则的关系

- **CS01 / R12-1**：本清单即"**一次性终局裁定**"的载体 —— 裁定后同源项**只去重不重评**（写入 `.trae/rules/development-workflow.md §2.14` 口径）。
- **CS03**：UW-1/UW-2 均**不因"可能有用"而预先接线**；仅在触发条件成立时动。
- **死代码只报告不删除**：本清单为**报告**；§4 的执行须经用户逐项裁定后启动。
- **R07-2**：UW-2 若选"补 flag"，须**同批**更新 `project_rules §1.4` 开关表 + `SAFETY_SWITCHES` 断言（否则 `lint:doc-code` 阻断）。

---

## §6 裁定记录（2026-10-07，用户）

| 项 | 裁定 | 触发条件（满足才重开） |
|---|---|---|
| **DC-1** `prompt.ts` 族（32 个零引用文件） | ⏸ **暂不处置**（**不删**） | ① 确认"工具级 LLM 指令面"设计**作废** ⇒ 再评估删除；② 决定**启用**该设计 ⇒ 改为接线（另立 spec：注入位置 + token 预算评估） |
| **DC-2** `ToolDef.prompt` 字段 | ⏸ **暂不处置**（**不删**） | 同 DC-1（两者同族根因，**须一并处置**） |
| **P0 纯删批次**（DC-4 · DC-5 · DC-3 a–d） | ⏸ **暂缓** | 下次清理窗口、或用户点名该批次时执行（四项均已取证为零消费者，执行时**仅需回归验证**） |
| **DC-1 纳入门禁候选**（R15-002 扩展） | ⏸ 暂缓 | 若 DC-1 最终删除，则**不必**扩门禁；若保留该族，再评估把 `prompt.ts` 纳入 R15-002 候选以防回流 |
| **UW-1** `additionalDirectories` | ✅ **维持现状**（不接线） | 出现"需在项目根外读写且用户已显式声明目录"的真实诉求 |
| **UW-2** settings 权限灰度开关 | ✅ **维持现状**（不加 flag） | 首次出现真实用户写入 `permissions` 段 |
| **BR-1** `CLAUDE.md` 兼容族 | ✅ **维持**（读取用户既有文件；已优先 `Liri.md`） | ⚠️ 唯 `MemdirService.ts:38/264` 的 `~/.pyapp/CLAUDE.md` 系本仓自有布局残留，改名须**迁移 + 保留后备读取**；单独产品裁定 |
| **BR-2** `CLAUDE_GUIDANCE` | ✅ **维持**（2026-09-26 已裁定合法；**有真实消费者** `ModelGuidance.ts:178`） | — |
| **BR-3** `~/.claude/local/claude` | ✅ **维持**（外部 Claude CLI 的**真实安装路径**） | — |

> **口径落点**：上表为**终局裁定**。此后**同源项不再重复评估**（R12-1 / `development-workflow.md §2.14`）；如需变更，须引用对应**触发条件**。
>
> **2026-11-18 更新**：本表「P0 纯删批次暂缓」已由用户点名执行（DC-4 更早已闭环；DC-5 + DC-3 a–d 本轮删除）；DC-1 族已随多轮清理闭环；DC-2 / UW / DCX / BR 维持。最新逐项复核见 **§8**，裁定见 **§8.1**。

---

## §7 DC-EXEC —— Execution 生命周期死面（P2-5，**2026-10-10 登记**）

> 来源：`dev_docs/20261010/升级优化方案-20261010.md` §3 **P2-5**（外部核验项 E-11）。
> **口径**：本清单**只登记不删除** —— `execution/**` 属 **CD07 关键域（执行/恢复）**，
> **不得**仅凭"静态零引用"删除；如需删除须走 **CD01–CD07 六步核查** + **独立提交**。
> 取证范围：`app/src` + `app/tests`（**同名不同物须区分**，见各项证据）。

### DCX-1 `WAITING_USER` 无**转移入点**

**证据（2026-10-10 实测）**
- `execution/types.ts:20/38-46/77` —— 仅在**枚举**、`TRANSITIONS` 表、`isActiveStatus()` 中出现；
- `execution/ExecutionStore.ts:54` —— 仅出现在 `ACTIVE_STATUSES` 列表；
- `execution/ExecutionManager.ts:394` / `execution/eventPayloads.ts:1099` —— 仅**注释**；
- **全 `app/src` 无任何** `status = 'WAITING_USER'` 写入点（无 `markWaitingUser` / 无状态转移调用）⇒ 该状态**永不可达**。
- `app/tests/gates/gateSelfProof.test.ts:210` —— 状态机自证**断言其合法出边**（`WAITING_USER → RUNNING`）。

**影响**：零行为影响（不可达状态）；但它是**状态机契约的一部分**（`isActiveStatus` / `listActive` 依赖它表示"占用中"）⇒ **删除会改变"占用中"语义面**。

**建议处置**：**保留登记**（若未来要开放"等待用户输入"的持久化态，此即预留位置；删除须先证明 `isActiveStatus/listActive` 语义可收窄）。
**备选**：① 接线（在需要"等待用户"的入口写入该状态）；② 删除（**须 CD01–CD07 六步核查** + 同步 `INV-EXEC-003` 状态机不变量与自证用例）。
**触发条件**：出现"执行需持久化等待用户输入"的真实需求时接线；否则维持。

### DCX-2 `ExecutionManager.heartbeat()` 无生产调用

**证据**：`execution/ExecutionManager.ts:197` 定义；全仓调用点**仅** `app/tests/execution/ExecutionManagerRecovery.test.ts:90`（测试）。
⚠️ **同名不同物（防误判）**：`session/activity/SessionActivityTracker.ts:106` 的 `this.heartbeat()` 与
`tools/AgentTool/SubAgentEngine.ts:385` 的 `getSubAgentEventPump().heartbeat(...)` 均**与本项无关**。

**影响**：零（`recover()` 的"心跳陈旧"判定读的是**记录里的 `heartbeatAt` 字段**，非本方法）。

**建议处置**：**保留登记**（`recover()` 的陈旧判定语义依赖 `heartbeatAt`；该方法为"执行期续期"的**预留写入面**，删除即无法表达"活跃执行续期"）。
**备选**：接线（长任务执行期定期续期，避免被误判为孤儿）—— **若接线须补用例**（续期后 `recover` 不得判 STALE）。
**触发条件**：出现"长任务被误判为孤儿（心跳陈旧）"的真实事件时接线。

### DCX-3 `ExecutionStore.purgeOlderThan()` 无生产调用

**证据**：`execution/ExecutionStore.ts:498` 定义；调用点**仅** `app/tests/execution/ExecutionStore.test.ts:189/197`（测试）。
**影响**：零行为影响；但**数据不清理** ⇒ `executions` / `execution_events` / `tool_calls` **随会话长期增长**（本仓未接入定期清理）。
**建议处置**：**保留登记**（该方法已实现且有用例；**接线**须先裁定"保留窗口"策略 —— 属**数据保留策略**变更）。
**备选**：接线（在启动或定时任务中按保留窗口清理）—— 须评估"清理是否会删掉仍被引用的执行记录"。
**触发条件**：出现"执行台账膨胀影响启动/查询"的真实观测时接线。

### DCX-4 `ExecutionStore.finishToolCall()` 无生产调用

**证据**：`execution/ExecutionStore.ts:422` 定义；调用点**仅** `app/tests/execution/ExecutionStore.test.ts:149/155`（测试）。
**影响**：零（工具调用结算在 `ExecutionManager.settleToolCall` 路径另有实现——**注意**：本方法的语义是"显式结算为 completed/failed"，与恢复期 `markUnsettledToolCallsUnknown` **互补**）。
**建议处置**：**保留登记**（与 DCX-2/3 同族：为"结算/清理"预留的写入面）。
**备选**：删除（须先证明 `settleToolCall` 已**完整**覆盖完成/失败两态且无遗留缺口 —— 属 CD01–CD07 核查项）。
**触发条件**：若确认 `settleToolCall` 已完全覆盖，则可在**独立提交**中删除并同步用例。

### DCX-5 （**已解除**）`ExecutionStore.listToolCalls()` —— 已由 **P0-4 接线**

**证据**：`execution/ExecutionManager.ts:449` —— P0-4（2026-10-10）在 `recover()` 中**新增生产消费**（读取 `unknown` 工具调用以按幂等性判定可否重放）。
**结论**：**不再是死面**（原判"仅测试引用"已过期）⇒ 本项**闭环移出**清单。
**触发条件**：若该消费点被移除（回退 P0-4），须**重新登记**。

---

### §7.1 执行顺序（如需处置，按批独立提交）

| 批次 | 内容 | 风险 | 预设 |
|---|---|---|---|
| **DCX-P0** | 无（**本清单默认不处置**） | — | 维持登记 |
| **DCX-P1** | DCX-2 **接线**（长任务续期） | 中（改执行期语义） | 须补"续期后不被判 STALE"用例 |
| **DCX-P2** | DCX-3 **接线**（台账清理） | 中（**数据保留策略**） | 须先裁定保留窗口 |
| **DCX-P3** | DCX-1 / DCX-4 **删除或接线** | 高（**关键域**） | **须 CD01–CD07 六步核查 + 独立提交**；删除须同步 `INV-EXEC-003` 与自证用例 |

---

## §8 复核（2026-11-18）：逐项现状与待裁定

> 复核方式：全仓 grep（**含 `app/tests` + `packages/**`**）· 文件存在性 · `git log` 在册核对。**路径已随物理包化订正**（`app/src/core|memory` → `packages/kernel|infra`，`app/src/execution` → `packages/service`）。

| 项 | 2026-11-18 实测 | 结论 |
|---|---|---|
| **DC-1** `prompt.ts` 族 | 现存仅 **3 个**（`GrepTool` / `FileWriteTool` / `FileEditTool`，均被 `tools/index.ts:167/171/175` 与工具本体引用）；原 32 个未引用文件已随 `be299590d` 之后的多轮清理删除 | ✅ **闭环**（无需再处置） |
| **DC-2** `ToolDef.prompt` 字段 | 字段仍在 `packages/infra/src/utils/toolContract/Tool.ts:899`；全仓仍无读取点 | ✅ **保留登记**（2026-11-18 裁定，见 §8.1-B） |
| **DC-3 a–d** | `AGENT_DESCRIPTION` / `SKILL_DESCRIPTION` / `TASK_OUTPUT_TOOL_DESCRIPTION` / `VOICE_OUTPUT_DESCRIPTION` 复核时仍**仅定义**（含 tests 零引用） | ✅ **已删除（2026-11-18）** |
| **DC-3 e** | `VOICE_INPUT_DESCRIPTION` 仍被 `tests/voice/VoiceInputTool.test.ts:100/193` 引用 | ✅ 保留（既有裁定） |
| **DC-4** `ERROR_SERVICE_ID` | **已于 2026-10-09 删除**（`packages/kernel/src/core/spi/ErrorTypes.ts:8-9` 与 `spi/README.md:35-36` 均有记录） | ✅ **闭环** |
| **DC-5** `MemoryTypeClassifier.ts` | 复核时位于 `packages/infra/src/memory/MemoryTypeClassifier.ts`，全仓零引用，且**未**被 `memory/index.ts` 导出 | ✅ **已删除（2026-11-18）** |
| **UW-1** `additionalDirectories` | 仍**只写不读**：`permissionsLoader.ts:54-59` 写入、`PermissionContext.ts:53` 定义，无读取方 | ✅ 维持现状（安全姿态变更须另裁） |
| **UW-2** settings 权限灰度 | 仍无 feature flag（按 2026-10-07 裁定） | ✅ 维持 |
| **UW-3** `ICollaborationPort` | 现位于 `packages/kernel/src/core/spi/CollaborationService.ts`；全仓仍**零生产消费**（仅 kernel-api-surface 登记） | ✅ 维持（用户已裁定建层） |
| **UW-4** `FlowEngine` | **已于 2026-12-26 退役**：先摘 `flows` 模块注册入口并跑测试（CD05），再删除 `app/src/flows/**` 与映射（CD06）；工作流编排唯一事实源为 `packages/workflow` seam | ✅ **闭环** |
| **UW-5** 轨 B LSP | **已于 2026-11-18 删除**（`fd29c967f`，14 文件 + 别名 + eslint 覆写） | ✅ **闭环** |
| **UW-6** `ALL_UNIFIED_RULES` | 复核仍成立：唯一生产入口 `checkDangerousCommand` → `PermissionPolicyManager.checkCommandPermission`，后者全仓零调用 ⇒ 仅测试引用 | ✅ 维持登记（CD07 安全域） |
| **BR-1** `CLAUDE.md` 兼容族 | 维持项未变；`MemdirService.ts:41` 仍写 `~/.pyapp/CLAUDE.md`（本仓自有布局残留） | ✅ 维持；Memdir 改名待产品裁定 |
| **BR-2 / BR-3** | `CLAUDE_GUIDANCE` 仍有真实消费（`ModelGuidance.ts:178`）；`~/.claude/local/claude` 仍为外部安装路径 | ✅ 维持 |
| **DCX-1** `WAITING_USER` | 仍无任何写入点（`types.ts:20/38-39/77`、`ExecutionStore.ts:76`、`executionProjection.ts:41` 仅声明/投影） | ✅ 维持（关键域） |
| **DCX-2** `heartbeat()` | 定义在 `packages/service/src/execution/ExecutionManager.ts:259`，调用点仍仅测试 | ✅ 维持（预留续期写入面） |
| **DCX-3** `purgeOlderThan()` | 定义 `ExecutionStore.ts:731`，调用点仍仅测试 | ✅ 维持（数据保留策略待裁） |
| **DCX-4** `finishToolCall()` | 定义 `ExecutionStore.ts:641`，调用点仍仅测试 | ✅ 维持 |
| **DCX-5** `listToolCalls()` | 仍由 `recover()` 生产消费（`ExecutionManager.ts:516`） | ✅ 已闭环移出 |

### §8.1 本次裁定（2026-11-18，用户）

| 组 | 内容 | 裁定 | 执行 |
|---|---|---|---|
| **A（纯删批次）** | DC-5 整文件 + DC-3 a–d 四常量 | ✅ **执行删除** | 已删 `packages/infra/src/memory/MemoryTypeClassifier.ts` + 4 处常量声明；`typecheck` 0 错、`tests/tools` + `tests/memory` **1787 pass / 0 fail** |
| **B（DC-2 字段）** | `ToolDef.prompt`（无读取点） | ✅ **保留登记**（与 DC-1 同族；设计未最终作废，单删字段收益极小） | 零代码 |
| **C（BR-1 Memdir）** | `~/.pyapp/CLAUDE.md` → `~/.pyapp/Liri.md` | ✅ **维持现状**（涉用户数据迁移，须另立产品裁定 + 幂等迁移 + 后备读取） | 零代码 |

> **回滚**：A 组改动尚未提交；提交后如需回滚，`git revert <该提交>` 即恢复文件与 4 处常量（CD06：独立提交 + 可回滚）。

### §8.2 复核（2026-11-19）：清单漂移复扫

> 触发：复查文档把本清单标为「⏸ 待用户逐项裁定（清单已漂移）」。本轮按 CD01–CD04 口径**全仓重扫**（含 `app/tests` + `packages/**`），逐项与 §8 对账。

| 项 | 2026-11-19 实测 | 与 §8 对比 | 结论 |
|---|---|---|---|
| **DC-1** | `app/src/tools/**/prompt.ts` 实测 **3 个**（`GrepTool` / `FileWriteTool` / `FileEditTool`） | 一致 | ✅ 闭环 |
| **DC-2** | 全仓仍无 `ToolDef.prompt` 读取点（命中均为**入参**：`params.prompt` / `input.prompt` / `snapshot.prompt`） | 一致 | ✅ 维持（§8.1-B） |
| **UW-1** | 仍**只写不读**；且两种形状并存：`permission/permissions.ts:17`（`string[]`，loader `:57-60` 写入，实际被使用者）· `utils/toolContract/PermissionContext.ts:53`（`Map`，**另一形状、同样零读取方**） | 一致（补充：两形状仍未统一） | ✅ 维持 |
| **UW-3** | `ICollaborationPort` 仅 kernel `spi/**` + 3 个 `agent/orchestration/*Adapter` + `spiWiring` + barrel；`packages/channels/…/OutboundGatewayPortAdapter` 属**入站网关端口**（同名不同物，勿并入） | 一致 | ✅ 维持 |
| **UW-4** | `FlowEngine` 已于 2026-12-26 按 CD05/CD06 退役删除（先摘 `flows` 模块注册入口 → 测试确认 → 删实现与映射） | 一致 | ✅ **闭环** |
| **UW-6** | 已按用户裁定 ① 收口（`@deprecated` + 每进程一次 `DeprecationWarning`，见上方 2026-11-19 记录） | **已推进** | ✅ 观察期 |
| **DCX-2/3/4** | 调用点仍**仅测试**；另 `SessionActivityTracker.ts:106` 的 `.heartbeat()` 属**同名不同物**（会话活动心跳，非 Execution 续期） | 一致 | ✅ 维持 |
| **BR-1** | `MemdirService.ts:41/267` 读 `~/.pyapp/CLAUDE.md`（本仓自有布局残留；**只读不写**） | ✅ **2026-11-19 已改读 `Liri.md`**（缺失回退旧名；测试 `memdirUserFile.test.ts`） |

**本轮结论**：**「⏸ 待逐项裁定」已不成立** —— 清单内所有条目均为「已闭环」或「已裁定维持 + 明确触发条件」，本轮**无新增待裁定项**；唯一推进项 UW-6 已按裁定 ① 落地。复查文档已同批订正。
