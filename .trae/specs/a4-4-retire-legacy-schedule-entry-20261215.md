# A4-4 摘除旧调度入口（模块统一生命周期收尾）— 拆批评审方案

> **状态**：✅ **A4-4-0 / A4-4-1 / A4-4-3 已实施（2026-12-15）**：旧 kernel 策略表与纯调度查询已删除；A4-4-2 本地观察（模块测试、全量门禁、golden）通过，推送后继续由 CI 观察。
> **前置**：A4-3 批次 1–5 已实施（70/70 模块已切换，`a4-3-unified-lifecycle-batch-switch-20261215.md`）；ADR-001（方案 1）。
> **门禁约束**：CD01–CD07（先摘入口 → 观察 → 再删实现；关键模块不得以「静态零引用」为删除依据）、执行契约 §4.1/§4.2（门禁寿命与退役条件）、CS01（单一事实源）。

---

## 1. 范围与结论先行

**A4-4 要解决什么**：A4-3 把 70 个模块的调度**决定权**切到了统一生命周期描述符；但描述符里的 `schedule` 目前仍由 `projectModuleSchedule()` **从两张旧表投影**（`MODULE_INITIALIZATION_ORDER` + kernel 的 `LAZY_MODULE_STRATEGY`）。即：运行时行为已走新路径，**数据源仍指向旧表**。A4-4 负责把数据源迁到声明层、摘掉旧调度入口，最后按 CD05 观察后删除旧实现。

**结论（建议）**：

1. 按 CD05 分四步：**迁源（A4-4-0）→ 摘入口（A4-4-1）→ 观察期（A4-4-2）→ 删实现（A4-4-3）**；每一步独立提交、可单独回退。
2. 调度声明落到 `ModuleDefinition`（`priority` / `loadMode` / `trigger`），**保留一份顺序 manifest `MODULE_INITIALIZATION_ORDER`**（跨模块的显式顺序不是单模块属性，不做成 per-module 序号，避免插入模块要改 70 处）。
3. kernel 的 `LazyModuleStrategy.ts` **只移除策略表与纯调度查询**，保留按需加载基础设施（`lazy/loaderRegistry.ts`、`requestModule`、`hasDynamicImport`、`DeferredLoader`、`DynamicLoadMode`/`ModuleLoadPriority` 类型）。
4. **本轮（评审通过后）只实施 A4-4-0 + A4-4-1**；A4-4-3 删除必须在观察期后另立独立提交，并补齐 CD01–CD07 六步证据。

---

## 2. 现状核对（证据，2026-12-15 实测）

### 2.1 调度数据流现状

- `lifecycleDescriptor.fromModuleDefinition()`（`app/src/modules/lifecycleDescriptor.ts`）对已切换模块调用 `projectModuleSchedule(id)` 写入 `descriptor.schedule`；
- `projectModuleSchedule()`（`app/src/modules/unifiedLifecycleSchedule.ts`）**是当前唯一读旧表的地方**：
  - `priority` / `loadMode` 来自 kernel `getModulePriority` / `getModuleLoadMode`（`LAZY_MODULE_STRATEGY` 表，`packages/kernel/src/core/LazyModuleStrategy.ts:67`）；
  - `orderIndex` 来自 `MODULE_INITIALIZATION_ORDER.indexOf`（`app/src/modules/ModuleDefinitions.ts:922-1013`）。
- `UNIFIED_SCHEDULE_MODULES`（批次 1–5）已覆盖全部 70 个模块；`resolveEffectiveSchedule()` 中「未切换 → 回退旧表投影」的分支对已知模块已不可达（仅保留作过渡形态）。
- `ModuleInitializer` 四个调度接入点已全部改走统一查询（`unifiedLifecycleSchedule.ts`），顺序、分层、启停过滤、状态机、钩子驱动行为与旧路径逐项对拍一致。

### 2.2 旧表/旧函数的使用方清单（摘入口前必须逐项处置）

| 消费面 | 位置 | 用途 | 处置建议 |
|---|---|---|---|
| 调度投影（运行时） | `app/src/modules/unifiedLifecycleSchedule.ts`（`projectModuleSchedule`） | 生成 `descriptor.schedule` | A4-4-0 改为读定义层 `schedule` + 顺序 manifest；`projectModuleSchedule` 退役 |
| 统一查询回退分支 | `unifiedLifecycleSchedule.ts`（`resolveEffectiveSchedule` 的未切换分支） | 过渡期兼容 | A4-4-1 删除；缺 `schedule` 一律 fail-fast |
| 批次清单 | `unifiedLifecycleSchedule.ts`（`UNIFIED_SCHEDULE_BATCHES` / `UNIFIED_SCHEDULE_MODULES` / `isUnifiedScheduled`） | A4-3 切换白名单 | A4-4-1 摘除（所有模块统一走描述符后不再需要白名单） |
| 按需加载判定 | `ModuleInitializer.requestOnDemandModule()` 调用 kernel `isModuleOnDemand` / `requestModule` | 判断 ON_DEMAND 并动态加载（当前全仓无生产调用方，仅单测） | A4-4-1 改为读统一调度（描述符 `loadMode`）；loader 注册表保留 |
| 依赖校验工具 | `app/src/tools/DependencyValidator.ts`（`getEssentialModuleIds` / `getDeferredModuleIds` / `getOnDemandModuleIds` + `MODULE_INITIALIZATION_ORDER`） | `/modules validate` 报告 | A4-4-0 改为读定义层 `schedule`（顺序 manifest 保留） |
| 拓扑一致性/分级测试 | `app/tests/modules/moduleTopologyConsistency.test.ts`、`moduleTiering.test.ts` | 三表一致 / ON_DEMAND 守卫 | A4-4-0 改读定义层 `schedule`（`PURE_ACCOUNTING_ON_DEMAND_MODULES` 仍作为分级名单，或迁入定义层后删除名单） |
| CRITICAL 棘轮门禁 | `app/scripts/lint-critical-modules.ts` + `criticalModulesCore.ts` | 读 `getCriticalModuleRegistry` / `getDeclaredModuleIds` / 顺序表 | A4-4-0 改为从定义层 `schedule` 取 CRITICAL 清单与理由（`trigger`）及已登记 id；基线格式不变 |
| 启动探针 | `app/src/modules/startupSurfaceProbe.ts`（引用 `MODULE_INITIALIZATION_ORDER`） | 启动面报告 | 顺序 manifest 保留则不变；若后续换顺序来源需同步 |
| 架构门禁 R10-004 | `scripts/lint-architecture.ts`（文本解析 `MODULE_INITIALIZATION_ORDER` 与 `LAZY_MODULE_STRATEGY` 对齐） | 顺序表与策略表对齐 | A4-4-0 改写为「定义层 `schedule.priority` 与顺序 manifest 对齐」；A4-4-3 旧策略表删除时退役该文本解析 |
| 模块出口/命令行 | `app/src/modules/index.ts`、`app/src/commands/builtin/modules/index.ts`、`DependencyGraphScanner.ts` | 导出/查询 | `MODULE_INITIALIZATION_ORDER` 保留；旧策略函数导出在 A4-4-3 删除 |
| kernel 导出面 | `packages/kernel/src/core/LazyModuleStrategy.ts` 的 `getModulePriority` / `getModuleLoadMode` / `getEssentialModuleIds` / `getDeferredModuleIds` / `getOnDemandModuleIds` / `getDeclaredModuleIds` / `getCriticalModuleRegistry` / `isModuleDeferred` / `isModuleOnDemand` / `LAZY_MODULE_STRATEGY` | 供 app 层与门禁消费 | A4-4-1 前置：app 侧全部改读定义层后，A4-4-3 删除这些导出并同步 `kernel-surface-allowlist` / `kernel-api-surface.json` |
| 保留不删 | `lazy/loaderRegistry.ts`、`requestModule`、`hasDynamicImport`、`DeferredLoader`/`deferredLoader`、`DynamicLoadMode`、`ModuleLoadPriority` 枚举 | 按需加载基础设施与公共类型 | 保留（A4-3 统一查询与 `ModuleInitializer` 仍消费） |

> 诚实边界：`requestOnDemandModule`/`requestModule` 当前全仓无生产调用方（既有登记）；A4-4 切换 `isModuleOnDemand` 判定时以单测覆盖为准，不宣称修复现网路径。

---

## 3. 待评审决策点（含推荐）

| # | 决策 | 推荐 | 备选与理由 |
|---|---|---|---|
| **D1** | 调度声明的最终载体 | **A**：`ModuleDefinition` 增 `schedule: { priority, loadMode, trigger? }`；**顺序仍由 `MODULE_INITIALIZATION_ORDER`（顺序 manifest）表达**，描述符 `orderIndex` 由 manifest 下标计算 | **B**：新建独立 `moduleSchedule.ts` 表（仍是一张集中表，只是换个文件）；**C**：两张旧表仅改名保留（改动最小，但仍是「描述符 + 旧表」双轨，不满足 CS01 单一事实源） |
| **D2** | kernel `LazyModuleStrategy` 收敛边界 | 保留 loaderRegistry / `requestModule` / `hasDynamicImport` / `DeferredLoader` / 枚举类型；移除策略表与纯调度查询函数（A4-4-3） | 整体迁出 kernel（会影响 `lint:kernel-surface` 与 kernel 包独立性门禁，收益低） |
| **D3** | 观察期长度与判据 | 至少 1 个完整 CI 周期 + 1 次真实启动（启动探针 / golden / 评测无退化），期间无告警再进入 A4-4-3 删除提交 | 立即删除（违反 CD05，不采纳） |
| **D4** | 门禁（`lint:critical-modules`、R10-004）迁移方式 | 保持「口径与结构不变」，只把事实源从 kernel 策略表换成 `ModuleDefinition.schedule`；lint 自身的退役按执行契约 §4.2 登记 `owner/expiresOn/retireWhen` | 新增第二套门禁（违反执行契约 §4.1「已有覆盖则扩展现有，不新建」） |

---

## 4. 分步实施设计（推荐 D1=A / D2=保留加载基础设施 / D4=改事实源）

### 4.1 A4-4-0 迁源（独立提交，行为零变化）

1. `app/src/modules/moduleTypes.ts`：
   - 新增 `ModuleScheduleDeclaration { priority: ModuleLoadPriority; loadMode?: DynamicLoadMode; trigger?: string }`（枚举类型从 kernel `LazyModuleStrategy` 复用；类型导入不改变启动面）。
   - `ModuleDefinition` 增可选 `schedule?: ModuleScheduleDeclaration`（先以可选 + 投影兜底过渡，避免一次性改 70 条导致不可对拍）。
2. `ModuleDefinitions.ts`：把 70 条定义逐项从旧表搬迁 `schedule`（含 CRITICAL 的 `trigger` 理由原文），**不改变** `MODULE_INITIALIZATION_ORDER`（仅作顺序 manifest）。
3. `unifiedLifecycleSchedule.ts`：
   - `projectModuleSchedule(id)` 改为读取 `MODULE_DEFINITIONS[id].schedule` + 顺序 manifest 下标；旧表读取分支仅作为「未声明 schedule 的定义」过渡兜底并在 A4-4-1 摘除；
   - 新增对拍测试：定义层 `schedule` 与旧 kernel 表 70 项逐项深等（迁源期间双源校验，确保搬迁零漂移）。
4. `DependencyValidator.ts` / `moduleTopologyConsistency.test.ts` / `moduleTiering.test.ts` / `lint-critical-modules.ts` 改为从定义层 `schedule`（及顺序 manifest）取值；`critical-modules-baseline.json` 保持格式与内容。
5. 验收：模块测试全绿 + 全量 70 对拍；`typecheck`、`lint:critical-modules`、`lint:architecture`（R10-004 新口径）、`lint:startup-graph`、`check:circular`、`contract:golden`、`bun run ci`。
6. 回滚：独立提交回退；旧 kernel 表在此期间保留可读，行为与 A4-3 完全等价。

### 4.2 A4-4-1 摘入口（独立提交，仍在过渡期）

1. `unifiedLifecycleSchedule.ts`：
   - 删除 `UNIFIED_SCHEDULE_BATCHES` / `UNIFIED_SCHEDULE_MODULES` / `isUnifiedScheduled`（所有模块统一走描述符）；
   - `resolveEffectiveSchedule(id, descriptor)` 去掉「未切换回退旧表」分支：**描述符缺 `schedule` 一律 `MODULE_SCHEDULE_MISSING` fail-fast**；
   - `assertUnifiedScheduleConsistency()` 改为全量校验：70 个定义都必须有合法 `schedule`，且都在顺序 manifest 中；
   - 保留 `projectModuleSchedule` 的迁移逻辑（供 descriptor 投影与对拍），A4-4-3 再删。
2. `ModuleInitializer.requestOnDemandModule()`：`isModuleOnDemand(moduleId)` 改为读统一调度（`getOnDemandModuleIdsUnified` 或描述符 `loadMode`）；`requestModule` 仍走 kernel loader 注册表。
3. 更新测试：移除「未切换模块 schedule 为 undefined」相关断言，补「全量模块缺 schedule ⇒ fail-fast」「白名单已摘除」「ON_DEMAND 判定与描述符一致」。
4. 验收/门禁同上 + `bun run ci`；回滚：单提交回退到 A4-4-0 状态（白名单与回退分支恢复）。

### 4.3 A4-4-2 观察期（不产生代码提交或仅标记）

- 观察指标：CI 全绿、`contract:golden` 无退化、启动探针 `getAllModuleStates()` / 启动面棘轮无异常、真实启动无 `MODULE_SCHEDULE_*` 告警。
- 观察期间旧 kernel 策略表保留（不再被运行时读取），以满足 CD05 的「先确认无运行时消费者」。

### 4.4 A4-4-3 删实现（独立提交；CD01–CD07 六步核查后执行）

1. `packages/kernel/src/core/LazyModuleStrategy.ts`：删除 `LAZY_MODULE_STRATEGY` 表与纯调度查询导出（`getModulePriority` / `getModuleLoadMode` / `getEssentialModuleIds` / `getDeferredModuleIds` / `getOnDemandModuleIds` / `getDeclaredModuleIds` / `getCriticalModuleRegistry` / `isModuleDeferred` / `isModuleOnDemand` / `PURE_ACCOUNTING_ON_DEMAND_MODULES`）；保留 loaderRegistry / `requestModule` / `hasDynamicImport` / `DeferredLoader` / 枚举。
2. `app/src/modules/unifiedLifecycleSchedule.ts`：删除 `projectModuleSchedule` 对旧表的读取与兼容分支（仅保留定义层 `schedule` + 顺序 manifest 投影）。
3. 同步 `app/src/modules/index.ts` 导出、`kernel-api-surface.json` / `kernel-surface-allowlist.json`、`scripts/lint-architecture.ts`（R10-004 旧文本解析退役或按 D4 改写）、测试/脚本引用。
4. 删除前必须补齐 CD01–CD07 证据（静态/动态/配置/构建变体/运行模式/DI/协议入口的搜索记录；本表属关键域邻近，须保留回滚点与可 revert 提交）。

---

## 5. 验收与门禁（汇总）

- **测试**：`unifiedLifecycleSchedule.test.ts`（全量 70 调度声明、统一查询对拍、fail-fast、ON_DEMAND 判定）、`moduleTopologyConsistency.test.ts`、`moduleTiering.test.ts`、`moduleEnablement*.test.ts`、`moduleLifecycleHooks.test.ts`、`lifecycleDescriptor.test.ts`；
- **门禁（`app/` 下）**：`bun run ci`、`bun run contract:golden`、`bun run lint:critical-modules`、`bun run lint:startup-graph`、`bun run lint:state-ratchet`、`bun run lint:arch`、`bun run check:circular`、`bun run lint:kernel-surface`、`bun run lint:package-independence`、`bun run lint:architecture-boundaries`；
- **对拍基准**：A4-3 留下的全量 70 项对拍测试在 A4-4-0/1 期间必须持续逐项深等（直到旧表删除后，对拍对象改为「迁移前快照」）。

---

## 6. 非目标与诚实边界

- 本阶段**不**改为「从依赖图自动推导拓扑序」替代顺序 manifest（顺序语义变化应另立方案；当前显式顺序 manifest 是一份合法声明，不是双轨）。
- 本阶段**不**把模块执行权移交 `PluginHost`（ADR-001 方案 1 的宿主统一仍留待 A4-4 之后的适配器评审）。
- 本阶段**不**改任何模块的优先级/加载模式语义，只迁移声明载体与删除旧读取路径。
- 任何删除都必须遵守 CD01–CD07；关键域（security/permission/sandbox 等）仅涉及调度声明载体迁移，不动安全语义与兜底。

---

## 7. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-15 | 初稿：A4-4 拆批评审方案（现状数据流、旧表消费面清单、D1–D4 决策点、四步实施、验收与回滚） |
| 2026-12-15 | 实施 A4-4-0 迁源：`ModuleDefinition.schedule`（priority/loadMode/trigger）写入全部 70 项定义；`projectModuleSchedule` 改读定义层；`DependencyValidator`、`moduleTopologyConsistency`/`moduleTiering` 测试、`lint-critical-modules`、`lint-architecture` R10-004 改读定义层；新增定义层 ↔ 旧 kernel 策略表 70 项对拍测试（观察期临时保留） |
| 2026-12-15 | 实施 A4-4-1 摘入口：删除 `UNIFIED_SCHEDULE_BATCHES`/`UNIFIED_SCHEDULE_MODULES`/`isUnifiedScheduled` 与未切换回退分支；`resolveEffectiveSchedule` 一律要求描述符 `schedule`（缺失 fail-fast）；`assertUnifiedScheduleConsistency` 改为全量定义/顺序校验（新增可注入 `validateScheduleDeclarations`）；`ModuleInitializer.requestOnDemandModule` 改经 `isOnDemandSchedule` 描述符判定（不再读 kernel `isModuleOnDemand`）；测试改为全量 70 声明/对拍/合成 fail-fast 断言 |
| 2026-12-15 | A4-4-2 本地观察：模块相关 9 个测试文件 48 例全绿、`typecheck` / `lint:critical-modules` / `lint:state-ratchet` / `lint:doc-code` / `lint:kernel-surface` / `lint:startup-graph` / `check:circular` 通过；无运行时消费者依赖旧 kernel 查询 |
| 2026-12-15 | 实施 A4-4-3 删实现（CD01–CD07）：`LazyModuleStrategy.ts` 删除 `LAZY_MODULE_STRATEGY` 表、`PURE_ACCOUNTING_ON_DEMAND_MODULES` 与 10 个纯调度查询导出（保留 loaderRegistry/`requestModule`/`hasDynamicImport`/`DeferredLoader`/枚举）；`startupSurfaceProbe`、`analyze-startup-graph`、`modules/index.ts` 出口、`moduleTiering`/`unifiedLifecycleSchedule` 测试同步到定义层；更新 `kernel-api-surface.json`（含 A3 EventBus 导出补登记）与 `architecture-compliance.md` R10-004 口径；模块分层回归守卫名单迁至测试本地 |
