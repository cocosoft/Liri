# A6-2 其余可抽模块迁移（首批 auto-reply + 已包化三域边界收尾）— 分批评审方案

> **状态**：✅ **A6-2 全部完成（2026-12-15）**：A6-2a（`auto-reply` 包化）、A6-2b（已包化三域边界收尾）、A6-2c（后续批次预审，6 候选暂不单独拆包）与 A6-2d（收尾检查）均已实施/完成。
> **前置**：A1 启停 / A2 服务契约 / A3 waterfall / A4 统一生命周期 / A5 profile 层叠已实施；A6-1（SDK 能力声明 + media 试点）与 A6-1-2（office 归位 a/b/c/d）已于 2026-12-15 完成。
> **上游**：`a6-1-module-migration-20261215.md` §4.4（A6-2/A6-4 后续）；`a0-base-hardening-audit-20261214.md` §1.2 四栏表；`base-hardening-and-pluginization-20261214.md` §3 A6。
> **门禁约束**：A6 迁移判据「禁用后剩余仍能起」；CD01–CD06（移动/删除旧实现前取证、独立提交、保留回滚路径）；CS01（单一事实源）；`lint:package-independence` / `lint:architecture-boundaries` / `lint:arch` / `typecheck` / 启停回归。

---

## 1. 范围与结论先行

**A6-2 要解决什么**：A6-1 已完成 SDK 类别试点（media）与 Office 复合域归位（doc/mail/calendar）。A6-2 接管 A0 四栏表中的「可抽」剩余项，按低风险优先逐批把 **app 侧残留业务实现**包化、把 **已在包内的可抽模块**做边界与启停收尾，并继续用「禁用单域后另两域与基座仍可启动」回归锁定。

**结论（推荐）**：

1. **首批选 `auto-reply`（A6-2a，独立提交）**：它是剩余候选中唯一仍完整住在 `app/src/auto-reply` 的低耦合小模块（3 个业务文件 + 1 个桶文件，约 22KB），依赖仅 `core`（可选 `error`），已有 `preChatAutoReply` / HTTP handlers 测试；迁移边界清晰、可独立回滚。
2. **第二批做已包化三域收尾（A6-2b）**：`docs` / `knowledge` / `buddy` 的业务实现已在 `packages/docs`、`packages/knowledge`、`packages/buddy`，本轮不重复搬运；只做包独立性/边界复核、app 侧入口薄化确认与单域禁用回归。`buddy` 的 `app/src/ui/buddy` 属 UI，不回收到包内。
3. **其余候选（A6-2c 预审后再定）**：`diagnostics` / `delivery` 当前嵌在 `packages/infra`，`lsp` / `remote` 当前嵌在 `packages/service`，`acp` 层归属仍有「留 core / 拆分待拍板」裁定，`insights` 的物理落点尚未确认；这些需要先做消费者与接口稳定性盘点，不在首批动刀。
4. **能力声明诚实边界**：`auto-reply` / `docs` / `knowledge` / `buddy` 无对应 SDK 类别（`PLUGIN_CATEGORIES` 现有 10 类 + `office`）⇒ 不新增伪类别，`pluginCapability` 保持 `undefined`；仅有 `speech` / `skill` 等现成类别的模块才按 A6-1-0 口径声明。

---

## 2. 现状核对（证据，2026-12-15）

### 2.1 A6-2 候选四栏（基于 A0 表 + 当前复核）

| 模块 id | 物理落点 | 声明依赖 | 当前 app 耦合 | 建议批次 / 判定 |
|---|---|---|---|---|
| `auto-reply` | `app/src/auto-reply`（`AutoReplyEngine.ts` 8.4KB、`preChatAutoReply.ts` 11.2KB、`defaults.ts` 1KB、`index.ts` 1.7KB） | `core`；可选 `error` | 仅 2 处动态相对导入（`coreApiAppDepsFacades.ts` `../auto-reply/index.js`、`channel-handlers.ts` `../../../auto-reply/index`）+ 1 处测试相对导入；引擎自持 `autoReplyEngine` 单例与 `resolveDataSubDir('auto-reply')` 落盘；已有经 `AutoReplyPort` 的 HTTP 薄壳 | **A6-2a 首批（推荐）**：新建 `@openliri/auto-reply` 包，app 改经包入口/端口 |
| `docs` | `packages/docs`（约 243KB） | `core`、`infrastructure`；可选 `memory`、`monitoring` | 业务已在包内；app 侧仅 `/docs` 命令 `app/src/commands/builtin/docs/Docs.ts` 等消费 `@modules/docs`；无 app 残留实现 | **A6-2b 收尾**：包独立性复核 + 单域禁用回归；不动 UI/命令 |
| `knowledge` | `packages/knowledge`（约 667KB） | `core`、`ai`；可选 `monitoring`、`memory`、`docs` | 业务已迁包（2026-12-08）；app 仅保留组合根 `entrypoints/init.ts`、`bootstrap/knowledgeRuntime.ts` 的运行时端口装配与工具 UI | **A6-2b 收尾**：确认组合根装配属 app 合法职责，补边界/启停复核 |
| `buddy` | `packages/buddy`（约 90KB）+ `app/src/ui/buddy` | `core`、`ui`；可选 `monitoring` | 业务在包内；UI 精灵等仍在 `app/src/ui/buddy`（UI 层，不搬入包）；facade 在 `coreApiAppDepsFacades.ts` 动态取用 | **A6-2b 收尾**：包独立性 + 启停回归；UI 不回迁 |
| `diagnostics` | `packages/infra/src/diagnostics` | `core`；可选 `monitoring` | 嵌在 infra 包内，由 `spiWiring.ts` 注册诊断探针 | **A6-2c 预审**：先确认稳定接口与跨 infra 消费者，再决定是否独立成包 |
| `delivery` | `packages/infra/src/runtimeHost/delivery` | `core`；可选 `monitoring` | 嵌在 infra 包内；可选投递适配 | **A6-2c 预审**：先确认适配器接口稳定性 |
| `lsp` | `packages/service/src/services/lsp` + `packages/tool-code/.../lsp` | `core`、`infrastructure` | 当前按需通道零调用（既有 `tool-sidecar-isolation.md` 登记） | **A6-2c 预审**：价值/落点待复核，不首批动 |
| `remote` | `packages/service/src/session/remote` | `core`、`infrastructure`、`security` | 实现分散，涉及 security 依赖 | **A6-2c 预审**：先做接口定位与安全域边界确认 |
| `acp` | `app/src/acp`（约 40 文件） | `core`；可选 `error`、`tools`、`monitoring`、`utils` | 协议适配体量大；`scripts/modules-to-layers.json` 登记其整模块留 core（拆分待拍板） | **A6-2c 预审**：体量/层归属均有待拍板项，不并入首批 |
| `insights` | 仅 `commands/builtin/insights` 命令入口，无同名实现目录 | `core` | 落点待确认 | **A6-2c 预审**：先确认是否有独立模块实现，避免为占位建空包 |

### 2.2 `auto-reply` 现有依赖与消费面（CD01–CD03 预查）

- 业务文件仅依赖：`@openliri/infra/error`、`@openliri/infra/environment`、`@openliri/infra/utils/common`、`@openliri/infra/monitoring`、`node:crypto`、`fs/path`；
- `preChatAutoReply.ts` 仅**类型导入** `@modules/channels/routing/messageRouterContract`（`@modules/channels` 在 app tsconfig 中映射到 `packages/channels`，不是 app 命名空间；包内可用同一别名，或按 channels 包公开子路径对齐）；
- 单例与持久化：`autoReplyEngine = new AutoReplyEngine(..., join(resolveDataSubDir('auto-reply'), 'rules.json'))`，路径语义由 `resolveDataSubDir` 决定，迁移后保持不变；
- 已有测试：`app/tests/auto-reply/preChatAutoReply.test.ts`（拒绝路径/冷却统计）、`app/tests/http/auto-reply-handlers.test.ts`（规则 CRUD）、`app/tests/session/sessionRouterWiring.test.ts` 等间接消费。

---

## 3. 待评审决策点（含推荐）

| # | 决策 | 推荐 | 备选与理由 |
|---|---|---|---|
| **D1** | A6-2 首批范围 | **A：`auto-reply` 单独首批（A6-2a）**，docs/knowledge/buddy 放第二批只做收尾 | B：首批同时动 `auto-reply` + `acp`（acp 体量与层归属待拍板，风险大）；C：只做已包化三域复核（不产生实际迁移价值） |
| **D2** | `auto-reply` 落点 | **A：新建 `packages/auto-reply`（`@openliri/auto-reply`，`@modules/auto-reply` 兼容别名）**，对齐 `packages/docs`/`packages/buddy` 现有包形态 | B：塞进 `packages/service`（该包已登记「需拆」，会加剧聚合）；C：留 app + 仅端口化（不满足 A6 包化目标） |
| **D3** | `app/src/auto-reply` 旧实现处置 | **A：消费方切到包入口后在独立提交中删除旧实现**（或仅保留薄转出桶，禁止双份实现） | B：长期保留 app 实现作为双轨（违反「双轨禁止」）；按 CD05 先切入口验证 → 再删实现 |
| **D4** | 能力声明 | **A：无匹配 SDK 类别的模块不声明 `pluginCapability`（保持 `undefined`）**；不新增伪类别 | B：强行映射到 `tool`/`middleware` 等现有类别（语义不符，污染宿主能力判定） |

---

## 4. 推荐推进步骤

### 4.1 A6-2a（首批：`auto-reply` 包化，独立提交）— ✅ 已实施（2026-12-15）

1. **新建 `packages/auto-reply`**：`package.json`（name `@openliri/auto-reply`、exports `.` / `./*`、层归属 app、仅依赖 infra/kernel/channels 既有包）+ `tsconfig.json`（`extends ../tsconfig.base.json`）+ `src/auto-reply/{AutoReplyEngine.ts,preChatAutoReply.ts,defaults.ts,index.ts}`；沿用现有 `resolveDataSubDir('auto-reply')` 持久化路径与日志/指标语义；
2. **app 侧装配与别名**：`app/tsconfig.json` 增加 `@openliri/auto-reply` / `@modules/auto-reply` 路径与包源 include；`coreApiAppDepsFacades.ts` 与 `channel-handlers.ts` 动态导入改为包入口；清理 `app/src/auto-reply` 前按 CD01–CD03 重搜全部静态/动态/测试消费者并保留回滚路径；
3. **不改变公开契约**：`AutoReplyPort` 方法集、HTTP 路由 `/v1/auto-reply/rules` 与错误体、`autoReplyEngine` 单例行为、`preChatAutoReply` 统计/冷却/限流语义均不变；
4. **测试与启停回归**：迁移既有 `preChatAutoReply.test.ts` / `auto-reply-handlers.test.ts`（或保留 app 测试并改导入路径）；新增/扩展 `modules.disabled:['auto-reply']` 启停回归（另域与基座 essential 仍可启动，禁用域 `MODULE_DISABLED` fail-fast）；如删旧实现，补 CD01–CD06 取证记录；
5. **验收**：`typecheck`、`lint:package-independence`（新包 0 命中 app/src）、`lint:architecture-boundaries`、`lint:arch`、`lint:state-ratchet`、`bun test` 相关套件、`bun run ci`、`bun run contract:golden` 不退化。

### 4.2 A6-2b（已包化三域边界收尾，独立提交）— ✅ 已实施（2026-12-15）

- 对 `docs` / `knowledge` / `buddy`：逐包复核 `lint:package-independence` / `lint:architecture-boundaries` / 运行时入口；确认 app 剩余代码只含组合根/命令/UI 薄适配；
- 对三域分别补 `modules.disabled:['docs'|'knowledge'|'buddy']` 启停回归（基座 essential 可启动、被禁域 fail-fast）；
- 若发现反向 import（`packages/*` import `@modules/*` app 命名空间）按端口补齐，不在包内反向 import；不新增 SDK 伪类别。

### 4.3 A6-2c（后续批次预审）— ✅ 预审完成（2026-12-15）

> 结论：6 个候选当前均**不满足**「低风险独立拆包」条件，本轮统一**不拆包、不新建空壳包**；逐项证据与后续待拍板项如下。

| 模块 id | 现状与物理落点 | 消费者 / 运行入口（证据） | 接口稳定性与层归属 | 预审结论 |
|---|---|---|---|---|
| `diagnostics` | `packages/infra/src/diagnostics`（12 文件，infra 层；含 `SystemHealthChecker` / `DiagnosticsService` / `DiagnosticService` / `loopProbe` / `CircuitBreaker` / `DependenciesChecker`） | 跨多层高频消费者（约 31 处 import）：`packages/service` 的 session storage / ArtifactRetention / FTS5SearchEngine、`packages/knowledge`（SemanticIndexUpdater / KnowledgeCompiler）、`packages/tasks`（goalRunBinding）、`packages/context-engine`（CompactionOrchestrator）、`packages/dream`（DreamEngine）、`packages/infra/src/memory`（MemoryDreamService）与 monitoring；app 侧 `LocalHTTPService`、`main.ts`、`monitoring-handlers.ts`、`init.ts`、`GitHubReleaseFetcher`、`chat/**`；单体插桩 `enterPhase/exitPhase/withPhase` 与报告服务混合 | 依赖 infra 的 config / monitoring / common / environment / utils；service 层直接消费 ⇒ 若搬为 app 层新包会造成 service→app 倒挂或环；`modules-to-layers` 未拆出独立层 | **不拆独立包**（保留 infra 能力）；若未来要拆，需先把 `common/phaseStack` 类插桩叶子与诊断报告服务拆开并定义端口，另立专项 |
| `delivery` | `packages/infra/src/runtimeHost/delivery`（6 文件：archiver / monitor / adapter / notifier + index；经 `@openliri/infra/runtimeHost` 桶转出） | 外部实际消费者仅 `app/src/infrastructure/http/handlers/files-handlers.ts` 取 `DiskSpaceMonitor`；`TranscriptArchiver` / `FailureNotifier` 仅在 infra 内 `ChronosBackgroundHousekeeping` 与自身使用；无模块生命周期钩子（`ModuleDefinition.delivery` 仅元数据，无 `initialize/onReady/onDestroy`） | `DeliveryAdapter` / `FailureNotifier` / `TranscriptArchiver` 接口集中在 infra；`scripts/modules-to-layers.json` 对原 `core/delivery` 的目标即为 `infra/runtime-host`（fs/child_process 能力），不属于业务域包 | **不拆包**（维持 infra/runtimeHost 能力）；module 元数据当前不影响直接 import，后续若需要启停语义须先定义端口再接线（诚实边界：本轮不改） |
| `lsp` | `packages/service/src/services/lsp`（3 文件：`DiagnosticRegistry.ts` / `PassiveFeedback.ts` / `index.ts`；旧 `app/src/lsp` 已不存在；`packages/tool-code` 另有独立 LSP sidecar 工具实现） | 全仓检索 `services/lsp` / `DiagnosticRegistry` / `PassiveFeedback` / `globalPassiveFeedback`：**无外部消费者**，仅自身互引与 barrel 转出；`ModuleDefinition.lsp` 无生命周期钩子；与 `tool-sidecar-isolation.md` 登记的「按需通道零调用」一致 | 当前运行期不可达；接口仅剩诊断注册表/被动反馈两文件，属于 service 内未接线残留 | **不建包；已完成保留观察评估（2026-12-15）**：外部消费者 0，按 CD01–CD06 裁定保留观察并标记 `@deprecated`（后续清理须先摘入口再独立提交删除） |
| `remote` | `packages/service/src/session/remote`（2 文件：`RemoteSessionManager.ts` / `index.ts`，约 320 行；依赖 `session/websocket/SessionsWebSocket` 与 session 类型） | 唯一消费者 `packages/service/src/session/SessionGateway.ts`（`createRemoteSessionManager`、`remoteSessions` 表、`getRemoteSession`），经 `session/index.ts` 转出；无 app 侧直接消费者；`ModuleDefinition.remote` 无生命周期钩子 | 与 session 核心强绑定；`session` 属 CD07 关键域，且依赖 service 内 websocket，拆独立包会切断 SessionGateway 所有权并引入跨包契约 | **不拆包**（保留 service/session 内聚合）；若后续要独立远程形态，先定安全/会话所有权端口与 CD07 评审 |
| `acp` | `app/src/acp`（41 文件 / 约 3,199 行：协议编解码、control-plane、runtime registry、persistent-bindings、websocket server/client 等） | 外部消费者仅 `app/src/bootstrap/moduleBridge/{ModuleBridgeSetup,ModuleBridgeRuntime,ModuleBridgeInit}.ts` 经 `@modules/acp` 取用；无 `packages/*` 反向依赖；`ModuleDefinition.acp` 无生命周期钩子 | `scripts/modules-to-layers.json` 明确登记 `acp` 为 **core 层且「待拍板裁定：整模块留 core 层（zone: protocol），拆分方案推迟到 P2」**；体量大、协议层与 boot 接线未分层 | **本轮不拆（已拍板 2026-12-15）**：整模块留 core（zone: protocol），boot 接线留 `app/src/bootstrap/moduleBridge`；纯协议包拆分归 P2 专项 |
| `insights` | 无 `app/src/insights` 实现目录；仅命令入口 `app/src/commands/builtin/insights/Insights.ts`；分析引擎实际已在 `@openliri/infra/analytics`（`insightsEngine` / `PerformanceMonitorService`） | 命令层经 `CommandContext.chatManager.getSessionMessages` 读会话消息并调用 infra analytics；`ModuleDefinition.insights` 仅元数据、无生命周期钩子、无独立模块实现 | 业务引擎已在 infra/analytics，命令适配留 app 属合法薄壳；没有可迁移的「独立模块包」标的 | **不建包（已评估 2026-12-15）**：保留元数据占位（归并 analytics/命令层，不造空壳、不破坏模块投影/启停表） |

**后续待拍板项（不阻塞 A6-2a/b 收尾）**：

1. `lsp`：**已完成 CD01–CD06 专项评估（2026-12-15）**：全仓静态/动态/测试消费者 0（仅模块内互引；`ModuleDefinition.lsp` 无生命周期钩子、无 app 动态导入；仅剩 `@openliri/service/services/lsp` 通配导出面）；裁定 **保留观察 + `@deprecated` 标记**，不在本轮删除；后续清理须先摘入口（模块定义/动态发现）、独立提交并保留回滚点；
2. `acp`：**已拍板（2026-12-15）**：维持整模块留 core（zone: protocol），boot 接线固定留 `app/src/bootstrap/moduleBridge`（唯一消费者），本轮不拆包；未来纯协议包拆分属 P2 专项；
3. `insights`：**已评估（2026-12-15）**：真实引擎在 `@openliri/infra/analytics`、CLI 薄壳在 `commands/builtin/insights`，无独立实现目录/钩子；裁定保留元数据占位（不造空壳包，不破坏模块投影/启停表）；
4. `diagnostics` / `delivery` / `remote`：维持现有 infra/service 能力边界，若后续出现插件化/启停接线需求再按端口化立项。

### 4.4 A6-2d（收尾检查）— ✅ 已完成（2026-12-15）

- **交付复核**：`auto-reply` 已迁 `packages/auto-reply` 且 app 仅剩组合根/HTTP 薄壳；`docs`/`knowledge`/`buddy` 包边界与单域禁用回归已锁定；A6-2c 6 个候选预审结论落盘（均暂不拆包，待拍板项清单见 §4.3）；
- **能力声明复核**：`moduleCapabilityContract.test.ts` 新增断言锁定 `auto-reply`/`docs`/`knowledge`/`buddy` 的 `pluginCapability` 保持 `undefined`（不伪造 SDK 类别）；
- **包与计数复核**：`STATUS.md` 已同步为 45 个 packages 子包 / 23 个拆包模块；`app/src/auto-reply` 已不存在，无第二份实现；`lint:package-independence` 命中 0 处；
- **验收**：`moduleCapabilityContract.test.ts` + `moduleEnablementInitializer.test.ts` 通过；`typecheck`、`lint:package-independence`、`lint:architecture-boundaries`、`lint:arch`、`lint:state-ratchet`、`lint:lockfile`、`lint:doc-code`、`lint:doc-alias` 通过；
- **诚实边界**：A6-2 不宣称完成 PluginHost 宿主接管（仍属 A6-4）；A6-2c 暂不拆包的 6 项及待拍板事项继续保持独立跟踪，不在收尾中顺手扩范围。

---

## 5. 验收、回滚与诚实边界

- **验收（每批）**：单测 + 模块启停回归 + `typecheck` + `bun run ci` + `bun run contract:golden` + `lint:arch` / `lint:package-independence` / `lint:architecture-boundaries` / `lint:state-ratchet`；
- **回滚**：每批独立提交；包化提交与 app 消费方切换同提交配对，回退即恢复 app 原实现路径；
- **诚实边界**：A6-2 不宣称完成 PluginHost 宿主接管（仍属 A6-4）；不新增 SDK 类别或伪 `pluginCapability`；不触碰 security/permission/sandbox/会话核心；`auto-reply` 包化不改变 HTTP API 与持久化路径。

---

## 6. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-15 | 初稿：A6-2 分批评审方案（候选现状核对、D1–D4 决策点、首批 `auto-reply` 包化步骤、已包化三域收尾与后续预审批次） |
| 2026-12-15 | 实施 A6-2a（`auto-reply` 包化）：新建 `packages/auto-reply`（`package.json` + 自包含 `tsconfig.json`），`app/src/auto-reply/{AutoReplyEngine,preChatAutoReply,defaults,index}.ts` 以 `git mv` 整体迁入 `packages/auto-reply/src/auto-reply/`（保留单例 `autoReplyEngine`、`resolveDataSubDir('auto-reply')` 持久化路径与日志/统计语义）；`app/tsconfig.json` 增 `@openliri/auto-reply` / `@modules/auto-reply` 别名与源 include/exclude；`coreApiAppDepsFacades.ts`、`channel-handlers.ts` 动态导入改为 `@openliri/auto-reply`，`preChatAutoReply.test.ts` 改从包入口导入；新增 `app/eslint.auto-reply.config.js` 并纳入 `eslint.packages.config.js` / `lint:packages`；`bun.lock` 更新新增 workspace；`scripts/modules-to-layers.json` 描述与 `app/docs/开发指南/architecture.md` 目录树同步。CD01–CD06 取证：全仓检索 `auto-reply` 静态/动态/测试消费者仅 3 处（门面、channel handler、单测），已全部切换为包别名；旧 `app/src/auto-reply` 实现随迁出删除（git rename，无第二份实现）；本提交为独立回滚点，revert 即恢复 app 原实现路径。状态字面量基线 `state-literal-baseline.json` 按 `--reason` 更新（`preChatAutoReply.ts` 路径迁移，3 处合法字面量随文件登记，并下调 4 处失效旧条目）。新增 `moduleEnablementInitializer.test.ts` 的 `modules.disabled:['auto-reply']` 回归（不进注册表/不可初始化/基座 essential 正常启动）。验证：`auto-reply` 相关测试（27 例）+ 模块启停测试（5 例）通过；app `typecheck` 与 `packages/auto-reply` 独立 `tsc` 通过；`lint:packages`、`lint:package-independence`（命中 0）、`lint:architecture-boundaries`、`lint:arch`、`lint:infra`、`lint:state-ratchet`、`lint:lockfile`、`lint:gate-parity`、`lint:error-handling`、`lint:doc-alias`、`lint:doc-code` 通过 |
| 2026-12-15 | 实施 A6-2b（已包化三域 `docs`/`knowledge`/`buddy` 边界收尾）：① 包独立性复核——`lint:package-independence` 命中 0 处 / 0 个文件；逐包检索确认 `packages/docs` 仅模板字符串中示例出现 `@modules/*`、`packages/knowledge` 仅 `CONTRIBUTING.md` 示例、`packages/buddy` 仅注释，无运行期/类型反向 import（`@modules` app 命名空间）；② app 入口复核——三域业务实现均已在包内，app 剩余仅为组合根（`entrypoints/init.ts`、`bootstrap/knowledgeRuntime.ts`、`coreApiAppDepsFacades.ts`）、命令（`commands/builtin/docs`、`commands/builtin/knowledge`）、HTTP 薄壳与 `ui/buddy`（UI 层不回迁），无第二份业务实现；③ 启停回归——`moduleEnablementInitializer.test.ts` 新增 `docs`/`knowledge`/`buddy` 单域禁用表驱动用例（被禁域不进注册表、不可初始化/懒加载 fail-fast，其余两域仍注册且启用，基座 `core` essential 正常启动）；④ 不新增 SDK 伪类别，三域 `pluginCapability` 保持 `undefined`。验证：`moduleEnablementInitializer.test.ts` 8 例通过；app `typecheck`、`packages/docs` / `packages/buddy` 独立 `tsc` 通过；`lint:package-independence`、`lint:architecture-boundaries`、`lint:state-ratchet` 通过 |
| 2026-12-15 | 完成 A6-2c 后续批次预审（无代码变更）：对 `diagnostics` / `delivery` / `lsp` / `remote` / `acp` / `insights` 逐项补消费者清单、物理落点与层归属评估（见 §4.3 表）。结论：6 项均不满足低风险独立拆包条件，本轮统一不拆包；待拍板项为 `lsp` 清理/保留评估、`acp` 层归属（modules-to-layers 登记留 core 待拍板）、`insights` 模块占位评估；`diagnostics`/`delivery`/`remote` 维持 infra/service 能力边界 |
| 2026-12-15 | 完成 A6-2d 收尾检查：复核 A6-2a/b/c 交付与包计数（45 packages 子包 / 23 拆包模块，`app/src/auto-reply` 无残留），在 `moduleCapabilityContract.test.ts` 新增断言锁定 `auto-reply`/`docs`/`knowledge`/`buddy` 的 `pluginCapability` 保持 `undefined`；验证 `moduleCapabilityContract.test.ts` + `moduleEnablementInitializer.test.ts`、`typecheck`、`lint:package-independence`、`lint:architecture-boundaries`、`lint:state-ratchet`、`lint:lockfile`、`lint:doc-code`、`lint:doc-alias` 通过 |
| 2026-12-15 | A6-2c `lsp` 待拍板项①评估完成：全仓静态/动态/测试消费者 0；`packages/service/src/services/lsp/index.ts` 标记 `@deprecated`（保留观察，不新增依赖）；后续清理须按 CD01–CD06 先摘模块入口并独立提交 |
| 2026-12-15 | A6-2c `acp`/`insights` 待拍板项②③完成：`acp` 维持 core 协议层（boot 接线留 moduleBridge，不拆包）；`insights` 保留元数据占位（引擎在 infra analytics、薄壳在命令层）；A6-2c 待拍板项全部收口（无行为变更） |
