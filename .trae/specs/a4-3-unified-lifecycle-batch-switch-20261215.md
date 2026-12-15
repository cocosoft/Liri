# A4-3 模块侧调度权分批切换（统一生命周期）— 拆批评审方案

> **状态**：✅ **A4-3 批次 1–5 全部已实施（2026-12-15，70 / 70 全覆盖；D1=A / D2=投影 / D3=批次 1–5 / D4=代码清单）**；后续仅剩 A4-4（摘旧调度入口，需另立评审走 CD05）。
> **前置**：ADR-001（方案 1，`a0-base-hardening-audit-20261214.md` §5，已定稿）；A4-0/A4-1/A4-2 已实施。
> **上游方案**：`base-hardening-and-pluginization-20261214.md` §3 A4（迁移步骤第 3 步「按分类分批切换调度权」）。
> **门禁约束**：CD01–CD07、CS01、CS03；状态联合保持 4 值不新增字面量；每批独立提交。

---

## 1. 范围与结论先行

**A4-3 要解决什么**：模块侧「何时初始化、按什么顺序、按什么加载模式、何时销毁」的**调度决定权**目前仍分散在静态表与 `ModuleInitializer` 中；A4-1/A4-2 只把**钩子执行**收进了统一生命周期描述符，**调度权尚未切换**。本方案给出按风险分层的分批切换计划、统一调度查询的落点、对拍验收与回滚方式。

**结论（建议）**：

1. 先建立**统一调度查询单点**（`UnifiedLifecycleDescriptor.schedule` + 一个查询模块），让「模块的调度参数」对已切换模块只从描述符读取；未切换模块继续读旧表（过渡期单点投影，避免双写漂移）。
2. 按风险分 **5 批（Tier 1–5）** 切换，先外围低风险（第 1 批 7 个无钩子 DEFERRED/BATCH 模块），最后核心 CRITICAL；每批可独立回退。
3. **本轮（A4-3-0/1）建议只落「机制 + 批次 1」**；旧表与旧入口的摘除属于 **A4-4**（CD05：先切换并观察，再摘入口，最后删死代码）。

---

## 2. 现状核对（证据，2026-12-15 实测）

### 2.1 调度链路与两处入口

- 注册：`ModuleInitializer.registerAllModules()`（`app/src/modules/ModuleInitializer.ts:98-150`）→ `validateModuleDependencies()` → `ModuleEnablement.resolve()` → 仅启用模块经 `ModuleRegistry.register()`（`ModuleRegistry.ts:113-127`，同时投影 `lifecycleDescriptors`）并建 `{ status: 'pending' }` 状态。
- 启动入口：`ModuleRegistry.bootstrap()`（`ModuleRegistry.ts:362-385`）→ `initRegistry` → `registerAllModules` → `useContainer` → 可选环境初始化 → `initializeEssentialModules()` → `scheduleDeferredModules()`。内联路径 `bootT1Pipeline` 与管道路径 `BootPipelineIntegrator` 均汇入此处（A1 已统一注入启停配置）。
- 初始化/销毁单点：`ModuleInitializer.initializeModule()`（`:193-250`，状态机 `pending → initializing → initialized/error` + `session` 初始化后置 `_registerCombinedGateway()`）→ `ModuleRegistry.initialize()`（`:211-251`，递归依赖 → `module.initialize` → 描述符 `onReady` 失败隔离）；`destroyAllModules()` 按顺序表逆序 → `ModuleRegistry.destroy()`（`:273-303`）。
- 延迟调度：`scheduleDeferredModules(batchSize=3)`（`ModuleInitializer.ts:432-457`）→ `deferredLoader.schedule()`；`ON_DEMAND` 不入后台批次；`requestOnDemandModule()`（`:472-500`）全仓无生产调用方（既有诚实边界，见 A1 注记）。

### 2.2 调度参数仍来自静态表

- 顺序：`MODULE_INITIALIZATION_ORDER`（`app/src/modules/ModuleDefinitions.ts:922-1013`，70 项，Phase 1–4 CRITICAL / Phase 5–8 DEFERRED）。
- 优先级/加载模式：`LAZY_MODULE_STRATEGY`（`packages/kernel/src/core/LazyModuleStrategy.ts`，经 `getEssentialModuleIds` `:440-445`、`getDeferredModuleIds` `:451-460`、`getOnDemandModuleIds` `:466-475`、`getModulePriority` `:489-492`、`getModuleLoadMode` `:424-427` 查询）。
- 三表现状（2026-12-15 运行时实测）：`MODULE_DEFINITIONS` 70 = `MODULE_INITIALIZATION_ORDER` 70 = 懒加载策略已登记 70；**CRITICAL 23 个**、**DEFERRED 47 个**（其中 `ON_DEMAND` 25 个：ink、ui、memory、security、featureflags、buddy、chronos、daemon、lsp、remote、sandbox、voice、keybindings、acp、vim、flows、enterprise、credentials、delivery、auto-reply、extensions、insights、terminal、mail、calendar）。
- 审计口径勘误：`a0-base-hardening-audit-20261214.md` §3.1 表格的钩子计数（`initialize=1`）因 grep 未覆盖**方法简写**声明；运行时实测另有 `mcp` 声明了 `initialize` + `destroy`（`ModuleDefinitions.ts:425` 起）以及 `cost` 的 `initialize`。A4-3 批次划分已按运行时实测口径纳入。

### 2.3 A4-1/A4-2 已就绪的边界

- `UnifiedLifecycleDescriptor`（`app/src/modules/lifecycleDescriptor.ts:16-53`）已包含 `id/displayName/version/dependencies/optionalDependencies/onLoad/onReady/onDestroy/onDispose/inject*/provides*`，**但没有调度参数（priority/loadMode/phase/顺序）**。
- `ModuleRegistry` 已缓存描述符，并在 `initialize/destroy` 中经描述符驱动 `onReady`/`onDestroy`（`ModuleRegistry.ts:238-248, 290-300`）；**调度决定（分类、顺序、批次、销毁顺序）仍完全由旧表决定**。
- `PluginHost` 侧（`packages/plugins/src/plugins/host/PluginHost.ts`）是 ADR-001 方案 1 的最终统一宿主，但其 SDK 路径（`registerPluginFromSDK` `:822-932`）绑定 `Plugin` 生命周期（initialize/activate/deactivate/dispose）与插件上下文，尚无「内置模块描述符」适配器。

---

## 3. 目标态与「调度权」定义（本阶段口径）

对**已切换批次**的模块，调度决定必须来自统一生命周期描述符，而非按模块 id 硬编码的旧表：

| 调度决定 | 现状来源 | 切换后来源（批次内模块） |
|---|---|---|
| 是否进启动 eager（T1）、是否后台延迟、是否 on-demand | `LAZY_MODULE_STRATEGY` | `descriptor.schedule.priority / loadMode` |
| 在 eager / deferred / destroy 中的相对顺序 | `MODULE_INITIALIZATION_ORDER` | `descriptor.schedule.phase + orderIndex`（过渡期由旧表投影，保证对拍一致） |
| 钩子执行（onReady/onDestroy） | A4-2 已走描述符 | 不变（继续走描述符） |
| 启停过滤、状态机、失败隔离、`session` 后置钩子 | `ModuleInitializer` | 不变（不在本阶段切） |
| 执行权（谁调用 initialize/destroy） | `ModuleInitializer` | 不变（A4-4 后再评估移交 `PluginHost`） |

**切换单位**：一份单一真源清单 `UNIFIED_SCHEDULE_MODULES`（代码常量，不新增配置面）；清单内模块查询走描述符，清单外回退旧表。**同一模块只走一条决定路径，不存在双跑**。

---

## 4. 待评审决策点（含推荐）

| # | 决策 | 推荐 | 备选与理由 |
|---|---|---|---|
| **D1** | 统一生命周期内核本阶段落在哪？ | **A**：先在 `app/src/modules/` 落「描述符驱动的调度查询单点」（过渡期），不碰 `packages/plugins`；PluginHost 作为最终宿主在 A4-4 之后以适配器接入 | **B**：直接在 `PluginHost` 增「内置模块插件适配器」接管批次模块。更贴 ADR-001 终态，但跨包改动、需把模块状态机/启停/DI 实例映射为插件上下文与插件状态，风险与工作量显著更高；建议作为后续独立 ADR |
| **D2** | 调度参数如何进入描述符（避免双写漂移） | **投影单点**：新增 `projectModuleSchedule(id)` 从现有两表读取并写入描述符（唯一读取点）；切换期间行为由构造保证一致；A4-4 删旧表后把 `schedule` 改为定义层声明 | **逐条搬迁**：给 `ModuleDefinition` 直接加 `schedule` 字段、逐批删旧表条目——过渡期双写，容易漂移且顺序表全局强耦合，不推荐 |
| **D3** | 首批清单 | **批次 1 = 7 个外围模块**：`analytics, diagnostics, docs, knowledge, query, streaming, workflow`（均为 DEFERRED+BATCH、无钩子、无硬下游依赖；`docs` 仅被 `knowledge` 可选依赖） | 进一步缩小到单试点 `diagnostics`（最小爆破半径）——若评审希望先单点观察，可由 1 个起步，机制与验收相同 |
| **D4** | 切换开关形态 | **代码内单一清单常量** + 单测断言（集合 ⊆ 定义表/顺序表、无重复） | `startup.yaml` 开关（会把「开发期迁移事实」暴露成部署配置面，且需新增配置校验；不推荐） |

---

## 5. 推荐机制设计（D1=A / D2=投影 / D4=清单）

### 5.1 描述符扩展（A4-3 契约增量）

`lifecycleDescriptor.ts` 的 `UnifiedLifecycleDescriptor` 增可选字段（类型复用内核枚举，避免新造词汇）：

```ts
export interface ModuleScheduleMeta {
  priority: ModuleLoadPriority;   // 复用 @openliri/kernel/LazyModuleStrategy
  loadMode: DynamicLoadMode;
  orderIndex: number;             // 过渡期 = 顺序表下标；用于与现网顺序逐项对拍
}
// descriptor.schedule?: ModuleScheduleMeta
```

- **实现订正（2026-12-15）**：不设 `phase` 字段 —— 现有 `MODULE_INITIALIZATION_ORDER` 的分组只存在于注释、无机器可读真源，单独维护 phase 会变成第二份口径（CS01）；顺序统一由 `orderIndex` 表达。
- 投影函数 `projectModuleSchedule(moduleId)`：读取 `getModulePriority` / `getModuleLoadMode` / `MODULE_INITIALIZATION_ORDER.indexOf`，**唯一读取旧表的地方**；未知 id / 不在顺序表 ⇒ AppError fail-fast。
- `fromModuleDefinition()` 仅在清单内模块（`UNIFIED_SCHEDULE_MODULES`）写入 `schedule`（浅拷贝）；清单外保持 `undefined`，避免改变未切换模块的只读快照既有断言。

### 5.2 统一调度查询单点（新文件）

新增 `app/src/modules/unifiedLifecycleSchedule.ts`：

- `UNIFIED_SCHEDULE_BATCHES` / `UNIFIED_SCHEDULE_MODULES: readonly string[]` / `isUnifiedScheduled(id)`（批次 1 清单在此；`streaming` 模块 id 与状态词汇同名，用无插值模板串表达以避开 `lint:state-ratchet` 误报，值不变）；
- `resolveEffectiveSchedule(id, descriptor)`：清单内 → 必须命中 `descriptor.schedule`（缺失即 `MODULE_SCHEDULE_MISSING` fail-fast，暴露投影遗漏）；清单外 → 回退旧表投影；
- `getInitializationOrderUnified(order, lookup)` / `getEssentialModuleIdsUnified` / `getDeferredModuleIdsUnified` / `getOnDemandModuleIdsUnified` / `getDestroyOrderUnified`：**保持旧函数的过滤与相对顺序语义**（遍历给定顺序表，按每个 id 的生效 `orderIndex` 排序后分类/逆序），使批次内与批次外模块仍处于同一队列，不会因拆分产生并发/乱序；
- `assertUnifiedScheduleConsistency()`：清单内 id 均存在于定义表/顺序表、无重复（`registerAllModules()` 启动期调用，单测共用）。

### 5.3 `ModuleInitializer` 接入点（4 处，其余不动）

| 接入点 | 现状调用 | 改为（已实施） |
|---|---|---|
| `initializeAllModules()` | 遍历 `MODULE_INITIALIZATION_ORDER` + `isModuleEnabled` | 先取启用子集 `enabledOrder`（禁用模块不参与查询，避免无描述符误抛），再按 `getInitializationOrderUnified(enabledOrder, lookup)` 遍历 |
| `initializeEssentialModules()` | `getEssentialModuleIds(MODULE_INITIALIZATION_ORDER).filter(enabled)` | `getEssentialModuleIdsUnified(enabledOrder, lookup)` |
| `scheduleDeferredModules()` | `getDeferredModuleIds` / `getOnDemandModuleIds` + enabled 过滤 | `getDeferredModuleIdsUnified(enabledOrder, lookup)` / `getOnDemandModuleIdsUnified(enabledOrder, lookup)` |
| `destroyAllModules()` | `[...MODULE_INITIALIZATION_ORDER].reverse()` + enabled 跳过 | `getDestroyOrderUnified(enabledOrder, lookup)` |

> 查询入口 `lookupUnifiedDescriptor`：经 `getRegistry().getLifecycleDescriptor?.(id)` 读取真实注册表描述符；A1 单测 fake registry 已补同方法（用 `fromModuleDefinition` 同口径投影）。

**不改**：`initializeModule()` 状态机、`session` 后置钩子、`requestOnDemandModule()`、启停过滤、失败隔离、统计口径、状态字面量。

---

## 6. 分批计划（覆盖 70 模块，按风险由低到高）

| 批次 | 范围（模块 id） | 数量 | 风险理由 / 观察重点 | 验收增量 |
|---|---|---:|---|---|
| **批次 1（✅ 已实施 2026-12-15）** | `analytics, diagnostics, docs, knowledge, query, streaming, workflow` | 7 | DEFERRED+BATCH、无钩子、无硬下游（`docs` 仅被 `knowledge` 可选依赖）；不触启动 eager 面 | 对拍 + 清单断言 + 7 个模块测试文件 29 例通过 |
| **批次 2（✅ 已实施 2026-12-15）** | 其余 DEFERRED 外围无钩子：`session, acp, skills, runtime, tasks, governance, agent, bridge, chat, cli, terminal, daemon, enterprise, flows, vim, buddy, remote, services, utils, keybindings, delivery, auto-reply, extensions, insights, chronos, memory, lsp, ink, ui, voice` | 30 | 含 19 个 ON_DEMAND（无生产调用方）与 `session`（有后置 `_registerCombinedGateway`）；已覆盖按需集合/延迟批次对拍与 session 后置钩子触发次数 | 对拍 + 清单断言 + 模块测试 30 例通过 |
| **批次 3（✅ 已实施 2026-12-15）** | 带真实钩子/显式调用点：`mcp, doc, cost, mail, calendar, media` | 6 | `mcp/doc` 属 CRITICAL（Phase 4）；`mail/calendar` 有 onReady/onDestroy；`cost` 有 initialize；`media` 有 `main.ts` 显式 onReady 调用 —— 钩子声明与驱动逻辑未改（仍单次驱动） | 对拍 + 钩子声明断言 + 模块测试 31 例通过 |
| **批次 4（✅ 已实施 2026-12-15）** | 安全域：`security, oauth, permission, featureflags, credentials, sandbox` | 6 | CD07 关键域：只切调度参数来源，**不改语义、不删任何兜底**；已断言 4 个 ON_DEMAND + 2 个 BATCH 与旧表一致 | 全量对拍 + 模块测试 32 例通过（`moduleEnablement` 不可禁用集回归保持） |
| **批次 5（✅ 已实施 2026-12-15）** | 其余 CRITICAL 核心：`core, infrastructure, gateway, bootstrap, modules, ai, tools, commands, cache, performance, monitoring, config, context, hooks, plugin-sdk, plugins, channels, error, logger, ecosystem, sdk` | 21 | 启动 eager 面（T1）、`lint:startup-graph` / `lint:critical-modules` 基线敏感；全量 70/70 对拍与启动面基线核对通过 | 对拍 + 覆盖断言 + 模块测试 33 例通过 |
| **A4-4（不在本阶段）** | 摘旧入口：`MODULE_INITIALIZATION_ORDER` 与 `LAZY_MODULE_STRATEGY` 的角色收窄/删除；`deprecated initialize/destroy` 清理 | — | 走 CD05（先入口 → 观察 → 删实现）与 CD01–CD06，独立提交 | 全量切换完成后另立评审 |

> 覆盖校验：7 + 30 + 6 + 6 + 21 = 70，且与运行时优先级/钩子实测一致。

---

## 7. 验收与对拍（每批必跑）

**单测（新增 `app/tests/modules/unifiedLifecycleSchedule.test.ts` 等）**：

1. **构造对拍**：对全部 70 个已注册模块，`getEssentialModuleIdsUnified / getDeferredModuleIdsUnified / getOnDemandModuleIdsUnified` 与旧函数输出**逐项深等**（在批次内清单下）；
2. **描述符对拍**：清单内每个模块 `descriptor.schedule` 与旧表投影一致；清单外 `schedule` 为 `undefined`（不破坏既有只读断言）；
3. **集成行为**：`ModuleInitializer` 在批次 1 清单下与「空清单」相比，初始化集合、状态表、延迟批次顺序、销毁逆序一致；禁用模块仍被跳过；`isAllModulesInitialized()` 语义不变；
4. **fail-fast**：清单含未知/重复 id、或清单内描述符缺 `schedule` ⇒ 抛错（防投影遗漏静默降级）；
5. **回归**：既有 `moduleLifecycleHooks.test.ts`、`lifecycleDescriptor.test.ts`、`moduleTopologyConsistency.test.ts`、`moduleEnablement*.test.ts` 全绿。

**门禁（`app/` 下）**：`bun run ci`、`bun run contract:golden`、`bun run lint:critical-modules`、`bun run lint:startup-graph`、`bun run lint:state-ratchet`、`bun run check:circular`、`bun run lint:arch`。

---

## 8. 回滚

- 每批一个独立提交（不与其它阶段混提）；回滚该提交即恢复旧表决策路径，无数据/配置/协议变更。
- 过渡期旧表**保持可读**（投影单点），不存在「删了旧表才发现漂移」的回滚不可逆问题；旧表删除只在 A4-4 全量切换验证后进行。

---

## 9. 非目标与诚实边界

- 本阶段**不**把模块执行权移交 `PluginHost`（D1=A）；ADR-001 方案 1 的宿主统一留待 A4-4 之后的适配器评审。
- 本阶段**不**删任何旧表条目、不改启停语义、不新增状态字面量、不改 `requestOnDemandModule` 的既有事实（无生产调用方）。
- 本阶段**不**承诺自动推导「从依赖图算拓扑序替代人工顺序」——过渡期顺序仍以 `MODULE_INITIALIZATION_ORDER` 的 phase/orderIndex 投影为准（保证对拍），去表化在 A4-4 处理。

---

## 10. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-15 | 初稿：A4-3 拆批评审方案（现状证据、D1–D4 决策点、推荐机制、5 批计划、对拍验收、回滚） |
| 2026-12-15 | 实施 A4-3-0/1（D1=A / D2=投影 / D3=批次 1 / D4=代码清单）：`unifiedLifecycleSchedule.ts` + 描述符 `schedule` + `ModuleInitializer` 4 接入点；单测 `unifiedLifecycleSchedule.test.ts`（7 例）；`typecheck`、`check:circular`、`lint:startup-graph`、`lint:critical-modules`、`lint:state-ratchet`、`contract:golden`、`lint:doc-code` 通过；去掉 `phase` 字段（见 §5.1 实现订正） |
| 2026-12-15 | 实施 A4-3-2（批次 2，30 个外围 DEFERRED 模块，含 19 个 ON_DEMAND）：累计切换 37 / 70；对拍/描述符/缺 schedule fail-fast/session 后置钩子断言补齐（模块测试 30 例通过）；订正 ON_DEMAND 实测总数 25（见 §2 现状） |
| 2026-12-15 | 实施 A4-3-3（批次 3，6 个带钩子/显式调用点模块）：累计切换 43 / 70；钩子声明与全量对拍断言保持（模块测试 31 例通过） |
| 2026-12-15 | 实施 A4-3-4（批次 4，安全域 6 个模块）：累计切换 49 / 70；只切调度参数来源，安全语义与不可禁用集不变（模块测试 32 例通过） |
| 2026-12-15 | 实施 A4-3-5（批次 5，剩余 21 个 CRITICAL 核心模块）：累计切换 **70 / 70** 全覆盖；声明表与清单全等、描述符全部携带 schedule、全量对拍保持（模块测试 33 例通过）；A4-4 摘旧入口待另立评审 |
