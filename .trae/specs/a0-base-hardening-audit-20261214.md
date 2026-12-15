# A0 基线审计报告 + ADR 初稿（基座加固 · PR-3）

> **状态**：📋 A0 审计完成（2026-12-14）；**无代码变更**；§5 的 ADR 均为**初稿待评审**
> **对应方案**：`.trae/specs/base-hardening-and-pluginization-20261214.md` §3 A0（A0-1 ~ A0-5、A0-3 ADR）
> **口径**：本报告所有读数均来自 2026-12-14 本机代码复验；每节附复核命令/证据行号，便于漂移时重算
> **原则**：审计只陈述事实与建议，不替评审拍板（待拍板项标「待评审」）

---

## 0. 摘要（先看这里）

1. **A0-1 依赖图**：现有三件工具中，`DependencyValidator` 可复用（但顺序完整性问题不计入 `valid`、未接门禁）；`DependencyGraphScanner` 可运行但口径很粗（不扫 `packages/*`、按目录名硬映射），**只能粗筛不能作为 A6 唯一依据**；`ModuleMigrationTool` 基于旧 `src/<module>` 假设，**不建议复用**。70 模块初判：可抽 15 / 需拆 8 / 不可抽 40 / 无收益 7（§1.2）。
2. **A0-2 启动时序**：**不要重排** `bootstrap()` 的「先注册、后环境初始化」——`initializeEnvironment` 注入的 `init()` 实际包含完整 T1（工具/插件/命令/监控/模型/Gateway/工作流模板/延迟预取），不是纯配置加载。推荐改为**由 entry 层在 `DIContainer.bootstrap` 前将 `StartupConfig.modules` 注入 `ModuleRegistry`**（两条启动路径都可行，且符合层向：`modules`=app 层、`bootstrap`=entry 层）。
3. **A0-4 生命周期钩子**：`initialize/destroy` 已被 Registry 调用但仅 `cost.initialize` 一处实际使用；`onLoad/onReady/onDestroy` 在定义层 0 处声明、Registry/Initializer 0 引用；实例侧 4 个模块（doc/mail/calendar/media）实现了它们，但仅 `doc.onReady`（HTTP 懒触发）与 `media.onReady`（main.ts）有调用方，**mail/calendar `onReady` 无调用方**（已有 `.trae/specs/module-onready-lifecycle.md` 专项审计，状态 ⛔ 未实施）。建议：`onReady`/`onDestroy` 属「接线」（A4 前置），`onLoad` 4 处实现均为日志空壳（可标 deprecated/删除），`initialize`/`destroy` 保留兼容不写进 A4 新契约。
4. **A0-5 拓扑一致性**：`MODULE_DEFINITIONS` 70 / `MODULE_INITIALIZATION_ORDER` 69 / `LAZY_MODULE_STRATEGY` 69，差集为 **`workflow`**；实测 `DependencyValidator.validateAllDependencies()` 返回 `valid=true` 但 `initializationOrderIssues=["模块 \"workflow\" 已定义但未出现在 MODULE_INITIALIZATION_ORDER 中"]`（`valid` 未计入该项，且该验证仅在 `/modules validate` 命令按需触发）；`workflow` 状态恒 `pending` ⇒ `isAllModulesInitialized()` 恒 `false`。建议优先 C-1「补登记进懒加载/顺序表」，若评审确认定义已废弃则走 C-2 删除（CD01–CD06）。
5. **ADR 初稿**（§5）：ADR-001 A4 方向（建议方案 1，待评审）、ADR-002 profile 层叠格式、ADR-003 waterfall `failClosed` 归属表、ADR-004 A1 时序/配置口径（已按 A0-2 定为 entry 注入，待评审确认）。

---

## 1. A0-1 依赖图审计

### 1.1 现有工具复用评估（先读后定）

| 工具 | 可复用？ | 实测证据 | 结论 |
|---|---|---|---|
| `app/src/tools/DependencyValidator.ts` | **可复用** | `validateAllDependencies()`（`:52-95`）覆盖：缺失依赖、环、`checkInitializationOrderCompleteness`（`:179-192`）、`checkInitializationOrderAlignment`（`:198-244`）、可选依赖、版本、拓扑排序；命令入口 `/modules validate`（`commands/builtin/modules/index.ts:78-124`） | 可作 A0-5/A1 的校验内核；**两处缺口**：① `valid = errors.length === 0 && circularDependencies.length === 0`（`:91-92`）**不计** `initializationOrderIssues`；② 仅命令按需调用，未接启动/CI 门禁 |
| `app/src/tools/DependencyGraphScanner.ts` | **可运行但口径粗，只作粗筛** | `bun app/src/tools/DependencyGraphScanner.ts`（`main()` 在模块加载时执行，`:567-570`）实测：扫描 1691 文件 / 定义 70 / 发现模块 82 / 未定义模块 12 / 定义无同名源文件 49 / 声明未实际 252 / 实际未声明 121 / 严重不一致 11；报告写 `~/.pyapp/data/cache/dependency-scan-report.json` | 仅映射 `app/src` 顶层目录名（`:87-139`），**不扫 `packages/*`**、对 `@openliri/*` 包 import 返回 null ⇒ 49 个「定义无源文件」多为已迁 `packages/` 的模块；不可作 A6 唯一依据，仅用于发现「未定义目录/明显漂移」 |
| `app/src/tools/ModuleMigrationTool.ts` | **不建议复用** | `discoverModules()` 写死扫描 `<root>/src`（`:58-81`），且按 `src/<moduleName>` 目录判断 `not_found`（`:86-101`） | 本仓源码根为 `app/src`，且多数模块已迁 `packages/` ⇒ 直接运行会大面积 `not_found`；A6 需要新写迁移/评估脚本 |

**复核命令（`app/` 下）**：

```bash
bun src/tools/DependencyGraphScanner.ts
bun -e "import { DependencyValidator } from './src/tools/DependencyValidator.ts'; const v=new DependencyValidator(); const r=v.validateAllDependencies(); console.log(JSON.stringify({valid:r.valid, issues:r.initializationOrderIssues, errors:r.errors, circular:r.circularDependencies.length, topo:r.topologicalOrder.length}))"
```

### 1.2 70 个模块初判四栏表（供 A6 排期，非最终结论）

**分类判据**（四栏）：
- **可抽**：业务域边界清晰、不在启动关键路径/不可禁用安全清单，可整体改为插件/包（仍需 A6 逐项验证与 SDK 分类补齐）。
- **需拆**：混合体、多职责或存在双轨重叠，必须先拆分/收敛再评估抽包。
- **不可抽**：基座内核/启动/安全门/工具与通道扩展点/UI 基础面，留基座或永不移出。
- **无收益**：逻辑占位（virtual、无独立同名实现）或体量过小、无独立生命周期，抽包只增维护成本。

> 物理落点来自 2026-12-14 目录扫描（同名目录定位 + `scripts/modules-to-layers.json` 的 virtual 标注）；「无同名目录」不代表无实现，多数落在 `packages/infra`、`packages/kernel`、`packages/service` 内。

| 模块 id | 类别 | 物理落点（主） | 声明硬依赖 | 初判 | 依据/备注 |
|---|---|---|---|---|---|
| core | CORE | `packages/kernel/src/core` | — | 不可抽 | 内核基座 |
| infrastructure | INFRASTRUCTURE | `app/src/infrastructure` + `packages/infra` | core | 不可抽 | 基础设施基座 |
| gateway | INFRASTRUCTURE | 逻辑 id（无同名目录；`packages/channels` / `packages/service/src/session/gateway`） | core,infrastructure | 无收益 | virtual 占据位（`modules-to-layers.json:161`） |
| bootstrap | INFRASTRUCTURE | `app/src/bootstrap` | core | 不可抽 | 启动引导（entry 层） |
| modules | INFRASTRUCTURE | `app/src/modules` | core | 不可抽 | 模块系统自身 |
| ai | AI | `app/src/ai` | core,infrastructure,error | 不可抽 | 模型管理与 AI 服务基座 |
| agent | AGENT | `app/src/agent` + `packages/agent` | core,ai,error | 需拆 | 代理执行与 subagent/tool-agent 多包耦合 |
| bridge | BRIDGE | `packages/service/src/bridge` | core,infrastructure,oauth,error | 不可抽 | 会话/远程桥接基础 |
| ink | UI | `app/src/ink` | core,infrastructure | 不可抽 | UI 渲染引擎 |
| ui | UI | `app/src/ui` | core,infrastructure,ink | 不可抽 | UI 组件基础面 |
| cli | CLI | `app/src/cli` | core,infrastructure | 不可抽 | CLI 交互基础 |
| tools | TOOLS | `app/src/tools` | core,infrastructure,error | 不可抽 | 唯一工具注册/执行面 |
| commands | COMMANDS | `app/src/commands` | core,cli | 不可抽 | 命令注册/执行基础 |
| memory | MEMORY | `packages/infra/src/memory` | core,infrastructure,error | 不可抽 | 记忆基础设施 |
| cache | CACHE | `packages/infra/src/cache`（+`utils/cache`、`kernel/src/core/cache`） | core,infrastructure | 不可抽 | 缓存基础设施 |
| security | SECURITY | `packages/infra/src/security` | core,infrastructure,error | 不可抽 | 安全门（不可禁用清单） |
| oauth | SECURITY | `packages/infra/src/oauth` | core,infrastructure,config | 不可抽 | 认证/安全基座 |
| permission | SECURITY | `packages/infra/src/permission` | core,security | 不可抽 | 安全门（不可禁用清单） |
| performance | PERFORMANCE | `packages/infra/src/performance` | core,infrastructure,error | 不可抽 | 性能观测基座 |
| monitoring | MONITORING | `packages/infra/src/monitoring` | core,infrastructure,error | 不可抽 | 观测基座 |
| featureflags | SECURITY | `packages/infra/src/featureflags` | core,infrastructure | 不可抽 | 开关基础（安全类） |
| analytics | OTHER | `packages/infra/src/analytics` + `packages/service/src/services/analytics` | core,infrastructure | 需拆 | 实现分散在两包，先收敛 |
| buddy | OTHER | `packages/buddy`（+`app/src/ui/buddy`） | core,ui | 可抽 | 低耦合业务域；依赖 ui，需复合契约评估 |
| chat | OTHER | `app/src/chat` | core,ai,error | 不可抽 | 会话/聊天运行时核心 |
| chronos | OTHER | `packages/infra/src/chronos` | core,infrastructure | 不可抽 | 定时/调度基础 |
| config | OTHER | `packages/infra/src/config` | core,infrastructure | 不可抽 | 配置基础 |
| context | OTHER | `app/src/context` | core,infrastructure,memory,monitoring | 不可抽 | 上下文管理基础 |
| cost | OTHER | `packages/infra/src/cost` + `app/src/ai/cost` | core,infrastructure | 不可抽 | 成本计量跨切面（模型/计费耦合） |
| docs | OTHER | `packages/docs` | core,infrastructure | 可抽 | 帮助文档域，非启动关键；注意与办公 `doc` 区分 |
| daemon | INFRASTRUCTURE | `packages/infra/src/daemon` | core,monitoring,chronos | 不可抽 | 进程管理/IPC 基础 |
| error | INFRASTRUCTURE | `packages/infra/src/error` | core | 不可抽 | 错误基础设施 |
| hooks | OTHER | `packages/hooks` + `app/src/hooks` | core,infrastructure | 不可抽 | 钩子/扩展点基础 |
| lsp | OTHER | `packages/service/src/services/lsp` + `packages/tool-code/.../lsp` | core,infrastructure | 可抽 | 语言服务协议适配；当前按需通道零调用（`tool-sidecar-isolation.md` 登记） |
| mcp | OTHER | `packages/mcp`（+`packages/service/src/mcp`） | core,infrastructure,featureflags,oauth | 不可抽 | MCP 协议基础 |
| plugin-sdk | OTHER | `packages/plugin-sdk` | — | 不可抽 | 插件 SDK 契约 |
| plugins | OTHER | `packages/plugins` + `app/src/plugins` | core,infrastructure | 不可抽 | 插件宿主/基础设施 |
| query | OTHER | `packages/query` | core,infrastructure | 需拆 | TAOR 查询引擎，体量/耦合需先拆 |
| remote | OTHER | `packages/service/src/session/remote` | core,infrastructure,security | 可抽 | 远程连接域；实现分散需先定位接口 |
| sandbox | OTHER | `packages/sandbox` | core,security,featureflags | 不可抽 | 安全门（不可禁用清单） |
| services | OTHER | `packages/service/src/services` | core,infrastructure | 需拆 | 多服务聚合（voice/mcp/analytics/...），多职责 |
| voice | OTHER | `packages/service/src/voice` | core,infrastructure,tools | 可抽 | SDK 已有 `speech` 分类候选 |
| streaming | OTHER | `packages/service/src/streaming` | core,infrastructure,services | 不可抽 | 流式基础能力（chat/ai 依赖） |
| utils | OTHER | `packages/infra/src/utils` | core,infrastructure | 不可抽 | 通用工具基础 |
| keybindings | OTHER | `app/src/keybindings` | core,infrastructure | 不可抽 | UI 交互基础（抽包无收益） |
| channels | OTHER | `packages/channels` | core | 不可抽 | 通道注册/平台适配基础面 |
| session | OTHER | `packages/service/src/session`（+`infra/state/session`） | core | 不可抽 | 会话核心（CD07 关键域） |
| skills | OTHER | `packages/skills` | core | 可抽 | SDK 已有 `skill` 分类 |
| runtime | OTHER | `app/src/runtime` + `packages/service/src/runtime` | core | 不可抽 | 运行时 API 基础 |
| acp | OTHER | `app/src/acp` | core | 可抽 | 协议适配，低启动耦合；SDK 无分类需评估 |
| tasks | OTHER | `app/src/tasks` + `packages/tasks` | core | 需拆 | 体量大（`app/src/tasks` 226 文件），与 tools/chat/chronos 耦合 |
| vim | OTHER | `app/src/vim` | core | 不可抽 | UI 交互基础（抽包无收益） |
| media | OTHER | `app/src/tools/media`（+`packages/tool-media`） | core | 可抽 | SDK 已有 `image_generation` 分类；低耦合 |
| flows | OTHER | `app/src/flows` | core | 需拆 | 与 `workflow` 双轨重叠（2 个逻辑模块/1 个 seam 包），先归并 |
| workflow | OTHER | `packages/workflow` | core | 需拆 | 与 `flows` 重叠 + 定义孤儿（见 §4）；先归并/补登记 |
| governance | OTHER | `packages/governance` | core | 不可抽 | 治理/权限/沙箱监控（安全相关） |
| enterprise | OTHER | `packages/infra/src/config/enterprise` | core | 无收益 | 企业配置域占位，无独立生命周期 |
| knowledge | OTHER | `packages/knowledge` | core,ai | 可抽 | 知识库域，边界清楚 |
| credentials | SECURITY | `app/src/ai/credentials` | core | 不可抽 | 凭据加密存储（安全相关） |
| delivery | OTHER | `packages/infra/src/runtimeHost/delivery` | core | 可抽 | 投递适配域，可选功能；先确认稳定接口 |
| auto-reply | OTHER | `app/src/auto-reply` | core | 可抽 | 低耦合可选功能（规则自动回复） |
| diagnostics | OTHER | `packages/infra/src/diagnostics` | core | 可抽 | 健康检查/诊断报告可选功能 |
| extensions | OTHER | 未定位同名目录 | core,plugin-sdk | 无收益 | 逻辑占位（Provider 扩展入口由 plugins/sdk 承载） |
| insights | OTHER | 未定位同名目录（仅 `commands/builtin/insights` 命令入口） | core | 可抽 | 对话洞察可选域；落点待 A6 确认 |
| logger | CORE | 逻辑 id（`packages/infra/src/monitoring/logs` + kernel `loggerFacade`） | core | 无收益 | virtual（`modules-to-layers.json:162`） |
| terminal | UI | 未定位同名目录 | core,logger | 无收益 | 无独立实现，UI 能力由 ink/ui/cli 承担 |
| ecosystem | CORE | 逻辑 id | core,logger | 无收益 | virtual（`:159`） |
| sdk | CORE | 逻辑 id | core,ecosystem | 无收益 | virtual（`:160`） |
| doc | OFFICE | `app/src/modules/doc` + `packages/office` + `packages/tool-office` | core,infrastructure,mcp,tools | **需拆** | A6 办公首批：先拆 `DocModule`（800 行）MCP 直连/健康检查与 `officeHandlers`（1628 行、33 导出 `handleXxx`）+ 补 SDK 复合契约 |
| mail | OFFICE | `app/src/modules/mail` + `packages/office` | core,infrastructure,tools | 可抽 | 边界清楚；前置：`onReady` 驱动缺失（`module-onready-lifecycle.md`）+ SDK 复合契约 |
| calendar | OFFICE | `app/src/modules/calendar` + `packages/office` | core,infrastructure,chronos | 可抽 | 同上 |

**初判计数**：可抽 **15**（buddy/docs/lsp/remote/voice/skills/acp/media/knowledge/delivery/auto-reply/diagnostics/insights/mail/calendar）· 需拆 **8**（agent/analytics/query/services/tasks/flows/workflow/doc）· 不可抽 **40** · 无收益 **7**（gateway/enterprise/extensions/logger/terminal/ecosystem/sdk）。

**关键包依赖（粗读，供 A6 参考）**：`packages/kernel` / `packages/infra` 是绝大多数模块的硬依赖底座（声明层面 `core` 67 模块、`monitoring` 60、`infrastructure` 34）；`packages/office`、`packages/workflow`、`packages/knowledge`、`packages/skills`、`packages/channels`、`packages/agent`、`packages/tasks`、`packages/query`、`packages/bridge`… 已是独立包，抽包工作的主要成本在 **app 侧适配代码**（`app/src/modules/*`、`app/src/tools/*`、`app/src/commands/*`）与生命周期接线，而非包拆分本身。

**诚实边界**：本表为**初判**，依据是模块类别、声明依赖、物理落点与既有专项审计；`DependencyGraphScanner` 的「声明 vs 实际」差异（252/121/11）因口径粗（不扫 `packages/*`）**不作为抽包判据**，A6 每迁一个模块前需按实际 import 图重新核实。

---

## 2. A0-2 启动时序与配置口径审计

### 2.1 现状时序（实测）

**主链路（`app/src/modules/ModuleRegistry.ts:306-327`）**：

```
bootstrap(container, options)
  :310 initRegistry(this)
  :312 moduleInitializer.registerAllModules()          ← 70 个全注册 + 全部建 pending 状态
  :314 useContainer(container)                          ← 同步已注册实例到 DI + resolveFallback
  :319 await initializeEnvironment(options.initializeEnvironment)
          └─ 内联路径注入 init()（bootT1Pipeline.ts:97-100）
              ├─ init.ts:132 loadStartupConfig()（startup.yaml 在这里才加载）
              ├─ :144 loadUserDataDirectory / :169 enableConfigs / :175 ensureDataDirectories
              ├─ :201 setupGracefulShutdown
              └─ :207+ 并行 T1：tools / plugins / commands / monitoring / model / gateway
                 :437 工作流模板域（registerWorkflowTemplateDomain）
                 :454 startDeferredPrefetches()
  :323 await initializeEssentialModules()               ← 仅 CRITICAL（来自 MODULE_INITIALIZATION_ORDER）
  :326 scheduleDeferredModules()                        ← DEFERRED 后台批次
```

**两条启动路径**：

| 路径 | 入口 | 调用方式 | 配置加载点 | 备注 |
|---|---|---|---|---|
| 内联路径 | `main.ts:1404` → `bootT1Pipeline.bootstrapModuleSystem()`（`bootT1Pipeline.ts:86-110`） | `getDIContainer().bootstrap(moduleRegistry, { ..., initializeEnvironment, registerSpis })` | `init()` 内 `loadStartupConfig()`（`init.ts:132`） | `init()` 同时完成 T1 子系统初始化 |
| 管道路径 | `BootPipelineIntegrator.ts:280-297`（Phase 4 `di:startup`） | `getDIContainer().bootstrap(moduleRegistry, { mode,args,debug,verbose,skipEnvInit })`（**不传 `initializeEnvironment`**） | Phase 2 `config:load`（`:166-182`）已 `loadStartupConfig()` 并写入 `ctx.data.set('startupConfig', config)` | `ModuleRegistry.initializeEnvironment` 无回调直接 return（`:341`） ⇒ 管道路径下 `init()` **不会**被模块系统调用 |

**其他事实**：
- `BootContext.data` 是 `Map<string, unknown>`（`BootPipeline.ts:60`）⇒ Phase 4 handler 可直接 `ctx.data.get('startupConfig')` 读取 Phase 2 的启动配置。
- `entrypoints/init.ts:55/72-74`：`_startupConfig` 与 `getStartupConfig()` 仅在内联路径被赋值；`getStartupConfig()` **零调用方**；管道路径的 `startupConfig` 只在 `ctx.data`，两套持有者互不相通。
- `DIContainer.bootstrap` 在 `moduleRegistry.bootstrap` 之后才 `registerSpis`（`:327-338`）并 `loadAll()/readyAll()`（`:340-342`，DI 服务钩子，与模块钩子同名不同物）。

### 2.2 备选结论与选定方案

- **R1（原方案 §2.3.1 草拟做法）：把 `registerAllModules()` 移到 `initializeEnvironment()` 之后** ⇒ **否决**。实测 `initializeEnvironment` 注入的 `init()` 覆盖完整 T1 子系统（工具/插件/命令/监控/模型/Gateway/工作流模板/延迟预取），不只是加载 `startup.yaml`；这样移动会把「模块注册」推迟到工具/插件/命令初始化之后，改变启动时序语义且扩大风险面。
- **R2：给 `loadStartupConfig()` 加全局缓存/单例** ⇒ **否决**。会产生跨调用/测试的全局状态（测试分桶改配置后会读到缓存旧值），且 `_startupConfig` 只在 `init()` 里赋值，缓存只会掩盖双持有者问题。
- **R3：`ModuleRegistry` 直接 import `bootstrap/StartupYamlLoader`** ⇒ **否决**。`modules` 属 **app 层**、`bootstrap` 属 **entry 层**（`scripts/modules-to-layers.json:155`、`:20`）⇒ app→entry 倒挂，`lint:arch` 不允许。
- **R4：注册后剔除禁用模块** ⇒ 可行但**不选**（需在 `ModuleRegistry` 增受控移除面，残留「已注册再摘除」中间态）。
- **选定方案：entry 注入**（符合层向 `entry → app`，不动 `bootstrap()` 内顺序）：
  1. `ModuleRegistry` 增加注入点（如 `configureModuleEnablement(cfg: StartupModulesConfig | undefined)`；未注入 ⇒ 默认全启）。
  2. **内联路径**：`bootT1Pipeline.bootstrapModuleSystem()` 在 `DIContainer.bootstrap` 调用前，用同目录 `loadStartupConfig()`（entry 层，合法）读 `modules` 段并注入 `moduleRegistry`；`init()` 仍按原样加载一次（同文件同结果，仅多一次只读解析，不改 `init()` 行为）。或由 `init()` 与 `bootstrapModuleSystem` 共享注入结果（实现时二选一，优先少改 `init()`）。
  3. **管道路径**：`BootPipelineIntegrator` Phase 4 从 `ctx.data.get('startupConfig')` 取 `modules` 段，在 `DIContainer.bootstrap` 前注入 `moduleRegistry`。
  4. `ModuleRegistry.bootstrap()` 把注入配置传给 `moduleInitializer.registerAllModules(cfg)`；`registerAllModules` 内构造 `ModuleEnablement` → `validate()`（fail-fast）→ 只注册启用模块、只建启用模块的 `initializationStates`。
  5. `StartupYamlLoader.validateConfig()`（`:337-365`）补 `modules.enabled/disabled` 类型校验（非字符串数组 → 报错），`ModuleEnablement.validate` 亦兜底 fail-fast（`mergeModules` 当前对非数组静默忽略，`:377-379`）。
- **A0-2 三个前置条件的验证结果**：

| 前置条件 | 结果 | 证据 |
|---|---|---|
| a. `init()` 不依赖「已注册模块清单/实例」 | **静态成立**（不构成选定方案的阻塞项；选定方案也不重排注册与 `init()`） | `entrypoints/init.ts` 全文件 grep `getRegistry / resolveModule / moduleRegistry / getDIContainer / getModuleDefinition / MODULE_DEFINITIONS` → 仅注释命中（`:113`、`:193`） |
| b. 管道路径能拿到 Phase 2 启动配置 | **成立** | `BootPipeline.ts:60` `data: Map<string, unknown>`；`BootPipelineIntegrator.ts:182` `ctx.data.set('startupConfig', ...)`；Phase 4 handler 可读（`:283-293`） |
| c. 两条路径的注册/初始化集合可对拍 | **可测**（需在 A1 抽公共纯函数 + 两条 entry 各打一次注入） | 注入点唯一（`ModuleRegistry.configureModuleEnablement`）；单测可分别模拟内联/管道注入同一 `modules` 配置，断言 `getAllModules()`/状态表一致 |

**遗留接口治理**：`entrypoints/init.ts:72` 的 `getStartupConfig()` 零调用与管道路径 `ctx.data` 脱节 ⇒ A1 定稿注入接口时一并归位（保留/标注 deprecated 或统一到一处）。

---

## 3. A0-4 生命周期钩子接线盘点

### 3.1 字段定义与使用现状（实测）

`ModuleDefinition`（`app/src/modules/moduleTypes.ts:43-56`）的 5 个钩子：

| 钩子 | 定义字段 | `MODULE_DEFINITIONS` 70 项声明次数 | `ModuleRegistry` / `ModuleInitializer` 调用 | 实例类实现（`app/src`） | 实际调用点 | 现状判定 |
|---|---|---|---|---|---|---|
| `initialize` | `:44`（注释 `@deprecated 由 onLoad 替代`） | **1**（`cost`，`ModuleDefinitions.ts:349`） | ✅ `ModuleRegistry.initialize()` `:212-214` | — | Registry 必经 | 已接线（仅 cost 用 `initialize` 间接导入 `initializeCostTrackingSystem`） |
| `destroy` | `:47`（`@deprecated 由 onDestroy 替代`） | **0** | ✅ `ModuleRegistry.destroy()` `:251-254` | — | Registry 必经 | 已接线但 0 声明（等效死字段） |
| `onLoad` | `:50` | **0** | ❌ 0 引用 | DocModule:130、MailModule:39、CalendarModule:47、MediaModule:53 | **无** | **空转**（4 处方法体均为纯日志） |
| `onReady` | `:53` | **0** | ❌ 0 引用 | DocModule:137、MailModule:43、CalendarModule:51、MediaModule:57 | 仅 `main.ts:665`（media）与 `officeHandlers.ts:219`（doc 的 HTTP 懒触发） | **半空转**：`MailModule.onReady` / `CalendarModule.onReady` **零调用方**（`.trae/specs/module-onready-lifecycle.md` 已专项审计，状态 ⛔ 未实施；其 `onReady` 负责注册 `mail:send` 与 4 个 calendar 工具） |
| `onDestroy` | `:56` | **0** | ❌ 0 引用 | DocModule:207、MailModule:80、CalendarModule:99、MediaModule:115 | **无** | **空转**（其中有真实清理：注销工具、停健康检查、flush 队列） |

**同名不同物（防混并）**：DI 服务钩子 `packages/kernel/src/core/di/types.ts:39-42` 的 `onLoad/onReady` 由 `ContainerScope.ts:199-236`（经 `DIContainer.bootstrap:341-342` 的 `loadAll()/readyAll()`）调用，类型是**服务实例**钩子，与 `ModuleDefinition` 钩子无关；A4 不得混并。

**复核命令**：

```bash
# 定义层钩子声明次数（应得 initialize=1，其余 0）
grep -nE '\b(initialize|destroy|onLoad|onReady|onDestroy)\s*[:(]' app/src/modules/ModuleDefinitions.ts
# 实例侧调用点（app/src 仅剩 2 处生产调用：media / doc）
grep -rnE '\.(onLoad|onReady|onDestroy)\(' app/src
```

### 3.2 三选一建议表（供 A4 ADR 拍板）

| 钩子 | 建议 | 理由 |
|---|---|---|
| `initialize` / `destroy` | **保留兼容，不写进 A4 新契约**；待 A4 迁移 `cost` 到统一生命周期后按 CD01–CD06 删字段 | 仅 1 处使用（cost）且已标 `@deprecated`；`destroy` 0 处声明 |
| `onReady` | **接线**（纳入 A4 统一生命周期契约；最小前置：先给 mail/calendar 补驱动，兑现 `module-onready-lifecycle.md` 的目标） | 它承担真实业务初始化（注册工具/MCP 连接/健康检查），缺失导致 mail/calendar 工具在运行期不可用（已有 spec 登记） |
| `onDestroy` | **接线**（纳入 A4 释放契约） | 真实清理逻辑存在（注销工具、停健康检查、flush 队列），不接会留悬挂注册/重复注册风险 |
| `onLoad` | **删除或标 `@deprecated` 保留但不写进契约**（推荐后者；`module-onready-lifecycle.md` 已把「onLoad」作为 `initialize` 的替代说明，但 4 处实现均为纯日志） | 无任何调用方且 4 处方法体都是 `logger.info('...加载中...')`，接线无收益；删除需走 CD01–CD06 |

---

## 4. A0-5 模块拓扑一致性盘点

### 4.1 实测差异

| 事实源 | 数量 | 与 `MODULE_DEFINITIONS` 差集 |
|---|---|---|
| `MODULE_DEFINITIONS`（`ModuleDefinitions.ts:21`） | **70** | — |
| `MODULE_INITIALIZATION_ORDER`（`:904-994`） | **69** | 缺 **`workflow`** |
| `LAZY_MODULE_STRATEGY`（`packages/kernel/src/core/LazyModuleStrategy.ts:67`） | **69** | 缺 **`workflow`** |

- `workflow` 定义（`ModuleDefinitions.ts:683-693`：`dependencies: ['core']`、`optionalDependencies: ['monitoring']`，无 `initialize` 等钩子）；`packages/workflow` 物理包存在（`packages/workflow/src/workflow` 9 文件），业务入口另有 `init.ts:437-449` 的 `registerWorkflowTemplateDomain()`（`app/src/workspace/workflowTemplateTool.ts`）；历史设计见 `.trae/specs/workflow-engine-seam.md`（D1/FR-1.2 曾要求注册该模块），`scripts/modules-to-layers.json:38` 注明「ModuleDefinitions 生命周期仍留 app」。
- **已存在的检查为何没拦住**：
  - `ModuleDefinitions.validateModuleDependencies()`（`:1034-1080`）只查「依赖存在 + 环」，不查顺序/懒加载覆盖；
  - `DependencyValidator.checkInitializationOrderCompleteness()`（`:179-192`）**能查出**缺失项，但 ① `valid` 只看 `errors + circularDependencies`（`:91-92`），`initializationOrderIssues` 不影响 `valid`；② 只在 `/modules validate` 命令按需调用（`commands/builtin/modules/index.ts:78-124`），未接启动或 CI 门禁。
- **实测输出（2026-12-14）**：

```json
{ "valid": true, "errors": [], "issues": ["模块 \"workflow\" 已定义但未出现在 MODULE_INITIALIZATION_ORDER 中"], "circular": 0, "topo": 70 }
```

- **运行期影响**：`registerAllModules()` 为全部 70 个定义建 `{ status: 'pending' }`（`ModuleInitializer.ts:92-96`）；`workflow` 既不在顺序表（`initializeEssentialModules` / `initializeAllModules` 不遍历）也不在懒加载表（`getDeferredModuleIds` 过滤 `LAZY_MODULE_STRATEGY`，`LazyModuleStrategy.ts:447-456`）⇒ 其状态永远 `pending` ⇒ `isAllModulesInitialized()`（`ModuleInitializer.ts:277-284`）遍历 `initializationStates` 恒返回 `false`；其便捷消费点见 `ModuleInitializer.ts:503-511`（`checkModuleInitialization().allInitialized`）。

### 4.2 处置建议（C-1 已实施：2026-12-15）

- **C-1（已实施）：补登记**
  - 在 `LAZY_MODULE_STRATEGY` 增加 `workflow`（`priority: DEFERRED`，默认 BATCH），并把 `'workflow'` 加入 `MODULE_INITIALIZATION_ORDER` 的第 8 相位（`flows` 之后）；
  - 结果：`DependencyValidator.initializationOrderIssues` 清空、`isAllModulesInitialized()` 可达成 `true`、`/modules` 列表不再标 `✗ workflow`；
  - 验证：`bun run lint:critical-modules`（DEFERRED 不入 CRITICAL 基线）、`bun run lint:startup-graph`（eager 图不变）、`bun run contract:golden` 不退化；单测 `moduleTopologyConsistency.test.ts` 断言三表一致、`getDeferredModuleIds` 含 `workflow`、`isAllModulesInitialized()` 恢复 `true`。
- **C-2：删除定义（若评审确认该定义已废弃）**
  - 严格走 CD01–CD06：先确认无运行时消费者（定义仅在 `MODULE_DEFINITIONS`；业务入口是 `registerWorkflowTemplateDomain` 与 `@openliri/workflow` 直接 import，与定义无关）→ 独立提交删除 `ModuleDefinitions.ts:683-693` 条目 → 同步更新 `workflow-engine-seam.md` 的历史断言/或注明已被包替代 → 观察；
  - 风险：可能触发启动面/测试中引用 `'workflow'` 模块 id 的断言（先在 `grep` 全仓确认后再删）。
- **门禁增强建议（可选，走执行契约 §4.1 四问后立项）**：让 `DependencyValidator` 把 `initializationOrderIssues` 纳入 `valid`（或新增 `lint:critical-modules` 配套检查 `MODULE_DEFINITIONS ⊆ ORDER ⊆ 懒加载表`），并在 A1 的单测中覆盖三表一致性；不建议在本 PR 改代码（本 PR 无代码变更）。

---

## 5. ADR 初稿（落 `.trae/specs/`，待评审）

### ADR-001：A4 两套机制收口方向（已定稿：方案 1，2026-12-15）

- **决策**：采用 **方案 1** —— 模块成为「第一方插件的内部呈现」：70 个 `ModuleDefinition` 适配为内置插件描述符，由 `PluginHost` 统一生命周期与启停（复用 `onDispose`、依赖管理、目录扫描、`SdkPluginAdapter` 工具注册/注销）。
- **理由**：`PluginHost` 已具备运行时启停/热重载/卸载/第三方目录扫描/签名信任能力（`app/src/plugins/index.ts:33-98`、`BundledPluginManager.ts:52-117`），模块侧反而缺 `onLoad/onReady/onDestroy` 驱动（§3）；方案 1 复用度更高。
- **前置条件**：① A0-4 钩子三选一结论落定；② A2a + A2b 服务契约就绪（已完成）。
- **分阶段实施（本轮只做 A4-0，不一次性搬 70 模块）**：
  - **A4-0（已实施）**：生命周期钩子接线 —— `ModuleRegistry.initialize()` 在 `initialize` 后统一驱动 `onReady`（失败隔离、不阻断启动）；`ModuleRegistry.destroy()` 在 `destroy` 后驱动 `onDestroy`（失败隔离）；`MODULE_DEFINITIONS` 的 `mail` / `calendar` 声明式挂载 `onReady`/`onDestroy` 并加幂等守卫（`onReady` 无调用方缺陷收敛）；`doc` 保留既有 HTTP 懒触发、`media` 保留 `main.ts` 显式调用（不新增重型启动阻塞），`onLoad` 不接线/不写入新契约；`initialize`/`destroy` 保留兼容。
  - **A4-1（已实施）**：统一生命周期描述符契约 `app/src/modules/lifecycleDescriptor.ts`（`UnifiedLifecycleDescriptor` + `fromModuleDefinition` / `createLifecycleDescriptors`），只读投影 70 个 `ModuleDefinition`（inject/provides/onDispose 位预留，兼容字段 `initialize/destroy` 不写入）；不改变旧调度路径。
  - **A4-2（已实施，只读并行适配）**：`ModuleRegistry` 维护 `lifecycleDescriptors` 缓存（register 时投影），`initialize/destroy` 经描述符驱动 `onReady`/`onDestroy`，并开放 `getLifecycleDescriptor(s)` 只读查询；调度权仍在旧路径，行为与 A4-0 等价。
  - **A4-3（批次 1–5 全部已实施，2026-12-15，70/70 全覆盖）**：拆批评审方案与实施记录见 `.trae/specs/a4-3-unified-lifecycle-batch-switch-20261215.md`（D1=A 描述符驱动调度查询单点 / D2=旧表单点投影 / D3=批次 1–5 覆盖全部 70 模块 / D4=代码清单）。已落地 `app/src/modules/unifiedLifecycleSchedule.ts`，`UnifiedLifecycleDescriptor.schedule` + `ModuleInitializer` 4 个接入点。
  - **A4-4（A4-4-0/1/2/3 全部已实施，2026-12-15）**：拆批方案与实施记录见 `.trae/specs/a4-4-retire-legacy-schedule-entry-20261215.md`。A4-4-0 迁源（`ModuleDefinition.schedule` 70 项）；A4-4-1 摘入口（批次白名单/未切换回退分支删除，`resolveEffectiveSchedule` 统一要求描述符 `schedule`）；A4-4-2 本地观察通过；A4-4-3 删除 kernel `LAZY_MODULE_STRATEGY` 策略表与 10 个纯调度查询导出（保留按需加载基础设施与枚举），并同步 `kernel-api-surface.json` / R10-004 文档 / 消费方测试。
  - **后续步骤**：A4-3/A4-4 已闭环；A6-1-0/1 已实施（`.trae/specs/a6-1-module-migration-20261215.md`：能力声明 + media 试点）；A6-1-2 Office 归位已完成；PluginHost 统一宿主（ADR-001 终态，A6-4）评审方案已出（`.trae/specs/a6-4-plugin-host-module-adapter-20261215.md`，A6-4-0），按「适配器 → bundled 分类收敛 → shadow 观察 → 分批切权 → 清理」推进。
- **状态**：已定稿（方案 1）；A4-0/A4-1/A4-2/A4-3（批次 1–5）/A4-4（0–3）已实施。

### ADR-002：profile × patch 组合配置格式与优先级（已定稿，2026-12-15 A5 实施）

- **格式**：沿用 `StartupConfig`（`app/src/bootstrap/StartupConfig.ts`），增量补 `profile?: string`；`LIRI_PROFILE` 环境变量优先于 `startup.yaml` 的 `profile` 字段选择叠加文件；profile 文件命名为 `startup.<profile>.yaml` / `.yml`（与 `startup.yaml` 同搜索路径 `.` / `config` / `searches/conf`），不新建第三套配置文件格式。
- **层级**：**默认 < profile 文件 < `startup.yaml`**（字段级覆盖）；v1 仅 profile 文件支持 `modules.enabled/disabled` 与 `plugins.*`（其它段忽略；环境变量层 v1 仅用于 `LIRI_PROFILE` 选择）。
- **校验**：profile 名仅允许 `[A-Za-z0-9_-]+`（防路径注入）；profile 缺失 / 非法 / `modules.*` 类型非法均记入 `parseErrors`（以 `profile` / `modules...` 开头），由 `extractModuleEnablementConfig()` **fail-fast** 阻断启动；合并后未知 id / enabled∩disabled 冲突 / 不可禁用集 / 硬依赖冲突仍由 `ModuleEnablement.resolve()` fail-fast。
- **落点**：`app/src/bootstrap/StartupYamlLoader.ts`（`findProfileFile` / `loadProfileOverlay` / `mergeWithDefault(parsed, profileParsed, effectiveProfile)`），复用既有 `mergeModules/mergePlugins`（CS01）。
- **状态**：已实施 → 测试 `app/tests/bootstrap/startupProfileMerge.test.ts`。

### ADR-005：B2 邮件入站 IMAP 选型（已定稿：内置 net/tls，2026-12-15）

- **决策**：采用**内置 `node:net` / `node:tls` 自实现最小 IMAP 客户端**，不引入 `imapflow` / `nodemailer`（仓库当前均未安装；与 `EmailChannel` 自研 SMTP 保持一致，不增加依赖/打包体积/许可证面）。
- **能力边界（如实）**：覆盖明文/TLS 直连/显式 STARTTLS 升级、`LOGIN` 或 OAuth2（`AUTH XOAUTH2`）认证 → `SELECT` → `FETCH 1:* (UID BODY.PEEK[])`、`Message-ID` 幂等去重、`In-Reply-To`/`References` 线程关联解析；不支持 IDLE 推送。
- **落点**：`packages/channels/src/channels/email/imapClient.ts`（`fetchImapInbox` / `parseRawImapMessage` / `dedupeImapMessages` / `collectThreadReferences`）；测试 `app/tests/channels/imapInboundStub.test.ts`（本机 TCP 桩，不触网）。
- **状态**：B2-1 已实施（客户端+去重+线程工具）；**B2-2 已实施（2026-12-15）**：`EmailChannel.createInboundAdapter()` 以 30s 默认轮询（`imapPollIntervalMs` 可配）接入 `fetchImapInbox`，首次立即拉取、跨轮询按 Message-ID 幂等去重、构造 `MessageContext`（`rawPayload.threadReferences` 回填），`stop()` 停止定时器；**STARTTLS 后续项已实施（2026-12-15）**：`fetchImapInbox` 支持 `starttls: true` 显式升级（`rejectUnauthorized` 可配、可注入升级器供本地桩测试），`EmailChannel` 透传 `imapStartTls`；**OAuth2 后续项已实施（2026-12-15）**：`authMethod:'oauth2'` + `accessToken` 走 `AUTH XOAUTH2`（SASL 失败挑战回空行收口），`EmailChannel` 透传 `imapAuthMethod`/`imapAccessToken`，本地桩覆盖成功/失败/缺 token。

### ADR-003：waterfall `failClosed` 归属表（初稿）

- **原则**：`EventBus.waterfall` 默认不透传成功猜测——**未登记的事件默认 `failClosed=false`（仅允许观测/增强型）**；准入/策略/安全类事件**必须** `failClosed=true` 且单独评审接入。
- **v1 登记（首个消费方已定）**：

| 事件（建议名） | 用途 | failClosed | 说明 |
|---|---|---|---|
| `system-prompt:fragment`（名称 A3 实施时定稿） | system-prompt 片段注入 | `false` | 片段注入失败 ⇒ 不注入该片段 + 记日志（不阻断对话） |
| （预留）观测/增强型链 | 日志 enrich / UI 提示 | `false` | 不得参与准入决策 |
| （预留）准入/审批/安全链 | permission / approval / sandbox | `true`（强制） | v1 **不接入**；接入前单独评审并在本表登记 |

- **语义要点**：优先级升序；`return await next()` 继续，不调 `next` 短路；异常/超时按 `failClosed` 处置；无监听器直通返回原值；禁止同 event 重入；`publish/publishAndWait` 语义逐字不变；`HookChain`（before/after/onError，无 next 改写）不替代本方法，禁止两套可改写链。
- **状态**：待评审（`failClosed` 归属表由安全/评审确认；首批仅登记 system-prompt 片段注入）。

### ADR-004：A1 启动配置口径与时序选型（按 A0-2 结论）

- **结论**：采用 **entry 注入**（§2.2 选定方案），**不重排** `ModuleRegistry.bootstrap()` 的注册/环境初始化顺序；`modules` 属 app 层不得反向 import `bootstrap`（entry 层）。
- **实现要点**：`ModuleRegistry` 增 `configureModuleEnablement` 注入点；内联路径 `bootT1Pipeline.bootstrapModuleSystem` 与管道路径 `BootPipelineIntegrator` Phase 4 各在 `DIContainer.bootstrap` 前注入；`registerAllModules` 接收配置并 `validate()` 后过滤注册；`StartupYamlLoader.validateConfig` 补 `modules.*` 类型校验。
- **测试要点**：两条路径注入同一配置的注册集合/状态表一致；未注入 ⇒ 默认全启；不可禁用集/冲突/未知 id fail-fast；禁用模块不进 `getAllModules()`/`getStatistics()`。
- **状态**：按 A0-2 已定（待评审确认；PR-1 据此实施）。

---

## 附：本报告证据与复核命令

| 主题 | 证据位置 | 复核方式 |
|---|---|---|
| 现有工具 | `app/src/tools/DependencyValidator.ts:52-95,179-192`；`DependencyGraphScanner.ts:87-139,567-570`；`ModuleMigrationTool.ts:58-101` | 读对应行段 / 按 §1.1 命令运行 |
| 70 模块初判 | `ModuleDefinitions.ts:21`（70 项）；`scripts/modules-to-layers.json:155,158-162`；§1.2 表 | `bun .tmp_s4/a0_inventory.mjs` 类脚本或读定义 |
| 启动时序 | `ModuleRegistry.ts:306-327`；`bootT1Pipeline.ts:86-110`；`init.ts:117-476`；`BootPipelineIntegrator.ts:166-182,280-297`；`BootPipeline.ts:60`；`DIContainer.ts:297-342` | 读对应行段 |
| 钩子盘点 | `moduleTypes.ts:43-56`；`ModuleDefinitions.ts:349`；`ModuleRegistry.ts:212-214,251-254`；`main.ts:665`；`officeHandlers.ts:219`；`module-onready-lifecycle.md` | `grep -nE '\.(onLoad\|onReady\|onDestroy)\(' app/src` |
| 拓扑孤儿 | `ModuleDefinitions.ts:683-693,904-994`；`LazyModuleStrategy.ts:67,447-456`；`ModuleInitializer.ts:92-96,277-284,503-511`；`DependencyValidator.ts:91-92,179-192` | 按 §1.1 第二条命令 + 顺序/懒加载计数 |
| 复核临时脚本 | `.tmp_s4/a0_inventory.mjs`、`.tmp_s4/a0_locate.mjs`、`.tmp_s4/a0-depscan.log`（未跟踪，可删） | 不作为长期依赖；结论已固化到本报告 |
