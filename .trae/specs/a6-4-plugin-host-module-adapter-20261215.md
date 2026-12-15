# A6-4 PluginHost 内置模块适配器与 bundled 条目收敛 — 分批评审方案

> **状态**：✅ **A6-4-0 ~ A6-4-5 已实施（2026-12-15）**：✅ A6-4-0 盘点/方案；✅ A6-4-1 适配器契约 + 70 模块投影；✅ A6-4-2 bundled 8 条目分类与元数据收敛；✅ A6-4-3 影子登记与观察；✅ A6-4-4 失败隔离语义确认 + batch1–batch8（60/70 模块生命周期执行权移交 PluginHost；剩余 security 6 + 会话核心 4 不切换）；✅ A6-4-5 旧入口清理（bundled 8 条目与包装类删除、台账同步；`bundled` 端口保留空实现）；✅ **A6-4 收尾验收完成（2026-12-15，当前约束口径，见 §4.7）**。
> **前置**：ADR-001（方案 1：模块成为第一方插件的内部呈现，`a0-base-hardening-audit-20261214.md` §5）；A4-0–A4-4 已完成（统一生命周期描述符 + 定义层调度声明）；A6-1（能力声明 + media 试点）与 A6-2（auto-reply 包化 + 已包化三域收尾）已完成。
> **上游方案**：`base-hardening-and-pluginization-20261214.md` §3 A6；`a6-1-module-migration-20261215.md` §4.4（A6-4 作为 ADR-001 终态）。
> **门禁约束**：CD01–CD07（删除走六步核查、关键模块不以静态零引用为删除依据）、CS01（单一事实源）、CS05（根因优先）；每阶段独立提交、保留回滚路径；不改 `security`/`permission`/`sandbox` 与会话核心。

---

## 1. 范围与结论先行

**A6-4 要解决什么**：ADR-001 方案 1 的终态是「70 个 `ModuleDefinition` 适配为内置插件描述符，由 `PluginHost` 统一生命周期与启停」。当前只完成了模块侧的半程：

- 模块侧已有 `UnifiedLifecycleDescriptor`（只读投影）与定义层 `schedule`（A4-1/A4-2/A4-4），但**没有** `ModuleDefinition → 插件描述符` 的适配器；
- `PluginHost.registerPluginFromSDK()` 只接收 SDK `Plugin`，无法直接承接内置模块描述符；
- `BundledPluginManager` 仍有 **8 个硬编码内置插件条目**，其中 3 个（`buddy` / `monitoring` / `media`）与 `MODULE_DEFINITIONS` 同名、5 个（`canvas` / `help` / `settings` / `status` / `welcome`）无对应模块定义，双清单来源不清。

**结论（建议）**：

1. **分阶段推进，先适配器后切权**：A6-4-1 先落「统一生命周期描述符 → SDK `Plugin`」的**纯适配器**与 70 模块投影（`只读并行适配`，不改变现有 `ModuleInitializer` 调度与任何启动行为）；调度权切换、shadow 观察、旧入口摘除与死代码删除按 CD05 后置。
2. **适配器放 `packages/plugins`，app 侧只做投影**：适配器输入是结构化的内置模块描述符（与 `UnifiedLifecycleDescriptor` 兼容，包内不反向 import app）；app 侧 `app/src/modules/builtinModulePlugins.ts` 从 `MODULE_DEFINITIONS` 经 `fromModuleDefinition()` 投影，保持「定义层单一事实源」。
3. **生命周期映射按 A4 结论，不复活旧钩子**：`onReady → activate`、`onDestroy → destroy`、`onDispose → context.onDispose`（LIFO 释放）；`onLoad` 不接线（A4-1 结论）；兼容字段 `initialize`/`destroy` 不进入新契约（A4-1 结论，`cost.initialize` 仍由旧模块路径消费）。
4. **bundled 8 条目先分类后收敛，不在适配器阶段删除**：先建立「模块承载（3） / 插件独立（5）」的分类与映射测试；删除 `bundled/*.ts` 与 8 条硬编码必须另立阶段并走 CD01–CD06（已有基线/证据登记引用 `SettingsPlugin.ts`、`MediaPlugin.ts`，不能以静态零引用直接删）。
5. **诚实边界**：A6-4-1 完成后**不宣称**模块已由 `PluginHost` 调度、不宣称 8 硬编码已删除、不宣称 `BundledPluginManager` 已与模块清单合并；只完成「适配器契约 + 70 模块可投影 + 生命周期映射可验证」。

---

## 2. 现状核对（证据，2026-12-15 实测）

### 2.1 `PluginHost` 侧能力与缺口

| 事实 | 证据 |
|---|---|
| SDK 程序化注册入口只接 SDK `Plugin` | `packages/plugins/src/plugins/host/PluginHost.ts:822-932`（`registerPluginFromSDK` → `resolveInject` → `finalizeSdkPluginRegistration` → `initialize`/`activate` → `registerTools`） |
| 注销顺序：`deactivate` → LIFO disposers → `destroy` → 注销工具/释放服务 | `PluginHost.ts:1105-1148`、`packages/plugins/src/plugins/core/SdkPluginAdapter.ts:181-228` |
| 内置插件目前只作 `PluginRegistry` 回退元数据，不加载类 | `PluginHost.ts:443-480`（`_ports.bundled.scan()` → `setFallback`）；`app/src/plugins/index.ts:47-71`（`bundled: { scan: () => new BundledPluginManager().scan() }`） |
| 尚无「内置模块描述符」适配器 | `a4-3-unified-lifecycle-batch-switch-20261215.md:42`；`a6-1-module-migration-20261215.md` §2.1 |

### 2.2 模块侧可投影契约（A4 已就绪）

- `UnifiedLifecycleDescriptor`：`id / displayName / version / dependencies / optionalDependencies / inject? / injectOptional? / provides? / onLoad? / onReady? / onDestroy? / onDispose? / schedule?`（`app/src/modules/lifecycleDescriptor.ts:20-40`）；
- `fromModuleDefinition()` 只读投影，**不写入**兼容字段 `initialize`/`destroy`（`:45-64`）；
- `ModuleRegistry.register()` 缓存描述符；`initialize()` 驱动 `initialize` → `onReady`（失败隔离）；`destroy()` 驱动 `destroy` → `onDestroy`（失败隔离）（`ModuleRegistry.ts:113-127, 211-303`）；
- 70 个模块均声明 `schedule`（A4-4），`MODULE_INITIALIZATION_ORDER` 为唯一顺序 manifest（`ModuleDefinitions.ts:1122-1213`）；
- 实际声明钩子的模块：`cost.initialize`（`ModuleDefinitions.ts:412-428`）、`mail.onReady/onDestroy`（`:1068-1076`）、`calendar.onReady/onDestroy`（`:1093-1101`）；`media` 无定义钩子，运行期由 `main.ts:661-664,751,890` 显式调用 `MediaModule.onReady()`（`app/src/tools/media/MediaModule.ts`）。

### 2.3 bundled 8 条目与模块映射（CD01–CD03 预查）

| bundled 条目（`BundledPluginManager.ts:52-117`） | 对应 `MODULE_DEFINITIONS` | 备注 |
|---|---|---|
| `buddy` | ✅ `buddy`（`ModuleDefinitions.ts:346-359`，DEFERRED/ON_DEMAND） | 模块能力 `pluginCapability` 未声明 |
| `monitoring` | ✅ `monitoring`（`:302-315`，CRITICAL） | 有 `MonitoringPlugin.ts` 包装，无实例化调用方 |
| `media` | ✅ `media`（`:795-807`，DEFERRED，`pluginCapability: image_generation`） | A6-1-1 已确认 bundled `MediaPlugin` 无实例化调用方，运行期走 `MediaModule` |
| `canvas` | ❌ 无同名模块定义 | 仅有 `CanvasToolPlugin.ts` 包装类 |
| `help` | ❌ 无同名模块定义 | 仅有 `HelpPlugin.ts` 包装类 |
| `settings` | ❌ 无同名模块定义 | 仅有 `SettingsPlugin.ts` 包装类；被 `error-handling-baseline.json:231`、`fix-evidence-registry.json:3470`、`app/tests/config/defaultLocaleTimezone.test.ts:81` 引用 |
| `status` | ❌ 无同名模块定义 | 仅有 `StatusPlugin.ts` 包装类 |
| `welcome` | ❌ 无同名模块定义 | 仅有 `WelcomePlugin.ts` 包装类 |

- 静态/动态消费检索（全仓排除 `node_modules`）：8 个类与 `create*Plugin` 工厂**只被 `app/src/plugins/bundled/index.ts` 转出**，无生产实例化调用；`SettingsPlugin.ts` 与 `MediaPlugin.ts` 另被架构基线/证据台账引用（不能直接删除）；`BundledPluginManager` 仅被 `app/src/plugins/index.ts:41,49` 使用。
- 结论：8 条硬编码条目当前是「**仅元数据回退来源**」；其中 3 条可回归模块定义单一真源，5 条属无模块承载的独立内置插件描述。分类清楚后再决定保留/降级/删除。

### 2.4 迁移边界（不在 A6-4 本轮）

- `security` / `permission` / `sandbox` / 会话核心不迁移、不改安全语义；
- `ModuleInitializer` 的启动时序、状态机、启停校验、失败隔离与 `session` 后置钩子不变；
- `PluginHost` 的第三方文件插件 / Python 插件 / 签名信任 / 能力授权路径不变。

---

## 3. 待评审决策点（含推荐）

| # | 决策 | 推荐 | 备选与理由 |
|---|---|---|---|
| **D1** | 适配器落点 | **A**：`packages/plugins/src/plugins/core/BuiltinModulePluginAdapter.ts`（纯映射，无 app 依赖），app 侧投影 `app/src/modules/builtinModulePlugins.ts` | B：写在 app 侧（无法被 `PluginHost` 其他宿主复用、后续跨包迁移需再搬）；C：直接改 `PluginHost` 内部（耦合模块概念） |
| **D2** | 生命周期映射 | **A**：`onReady ↔ activate`、`onDestroy ↔ destroy`、`onDispose ↔ context.onDispose`；`onLoad` 不接线；`initialize`/`destroy` 兼容字段不投影 | B：把 `onLoad` 映射到 `initialize`（违背 A4-1「不接线」结论）；C：映射到旧 `Plugin`（`bundled/`）接口（该接口非 SDK，无注册链路） |
| **D3** | 调度权切换时机 | **A**：A6-4-1 不切权，`ModuleInitializer` 仍是唯一调度者；后续另做「shadow 注册/观察 → 按风险分批切换」 | B：适配器落地即用 `PluginHost` 接管启动（跨 70 模块顺序/优先级/启停，行为差异与回滚风险过大） |
| **D4** | bundled 8 条目收敛 | **A**：先分类（3 模块承载 / 5 插件独立）并补映射测试；后续阶段再让模块承载条目从 `MODULE_DEFINITIONS` 派生元数据；5 条独立项保留待评估，不删除 | B：直接把 8 条替换为 70 个模块全量映射（超出当前 `PluginRegistry` 回退语义，会改变插件列表可见性）；C：立即删除 8 条与 `bundled/*.ts`（违反 CD05/CD07，且触达基线引用） |
| **D5** | 分批顺序（后续阶段） | **A**：先低风险 DEFERRED/BATCH 无钩子模块（如 `analytics` / `diagnostics` / `docs` / `knowledge` / `query` / `streaming` / `workflow`），再钩子模块（`mail`/`calendar`/`cost`/`media`），最后 CRITICAL 与安全域（安全域不迁） | B：从 CRITICAL 开始（启动风险高，不可取） |

---

## 4. 分阶段实施设计

### 4.1 A6-4-0 盘点与评审方案（本文档，独立提交）

- 盘点 `PluginHost` / `BundledPluginManager` / 模块描述符现状与 8 条目映射；
- 定 D1–D5 推荐与后续有序列表；
- 不改代码。

### 4.2 A6-4-1 适配器契约 + 70 模块投影（✅ 已实施，独立提交，2026-12-15）

1. **新增 `packages/plugins/src/plugins/core/BuiltinModulePluginAdapter.ts`**：
   - 定义 `BuiltinModuleDescriptor`（与 `UnifiedLifecycleDescriptor` 结构兼容，另含可选 `description` / `category`）；
   - 导出 `toBuiltinModulePlugin(descriptor): Plugin`（经 `createPlugin` 构造 SDK `Plugin`）：
     - 元数据：`id = descriptor.id`、`name = descriptor.displayName`、`version`、`description`（缺省 `Built-in module: <id>`）、`author = 'Liri built-in'`、`tags = ['builtin', 'module']`、`category = descriptor.category ?? 'module'`；
     - 依赖/服务声明：`dependencies` / `optionalDependencies` / `inject` / `injectOptional` / `provides` 浅拷贝透传；
     - 生命周期：`activate` 先登记 `descriptor.onDispose` 到 `context.onDispose`（若存在），再调用 `descriptor.onReady`；`destroy` 调用 `descriptor.onDestroy`；`initialize` / `deactivate` 不声明（避免与旧模块 `cost.initialize` 及 A4 结论冲突）；
     - 明确不读取/不透传 `onLoad` 与兼容字段 `initialize`/`destroy`；
   - 从 `packages/plugins/src/plugins/index.ts` 导出类型与函数（R03-002 单点出口）。
2. **新增 `app/src/modules/builtinModulePlugins.ts`**：
   - 从 `MODULE_DEFINITIONS` 取定义、经 `fromModuleDefinition()` 投影为 `UnifiedLifecycleDescriptor`，再转为 `BuiltinModuleDescriptor`（补 `description` = 定义描述、`category` = `pluginCapability ?? category`）；
   - 导出 `toBuiltinModuleDescriptor(definition)` 与 `createBuiltinModulePlugins(order = MODULE_INITIALIZATION_ORDER)`；
   - **不接线启动路径**（`ModuleInitializer` / `ModuleRegistry` / `init.ts` 不调用），保持行为零变化；待 A6-4-2+ 的 shadow/切换阶段消费。
3. **新增测试**（`app/tests/plugins/builtinModuleAdapter.test.ts`）：
   - 合成描述符：元数据/数组拷贝/`inject/provides` 透传/缺省字段；`activate` 调用 `onReady`、`unregisterPluginFromSDK` 顺序为 `onReady → onDispose → onDestroy`；`onLoad` 不被调用；
   - 全量 70 模块投影：数量 70、id 与定义表一致、顺序遵循顺序 manifest；`mail` / `calendar` 携带 `onReady`+`onDestroy`；`cost` 的兼容 `initialize` 不进入插件描述符；`media` 无生命周期钩子；
   - 与 `PluginHost` 集成：用 stub 端口创建 host，注册单个模块适配器插件并注销，验证服务/生命周期链路（不启动完整应用）。
4. **验收**：`bun test app/tests/plugins/builtinModuleAdapter.test.ts`、既有模块/插件测试、`typecheck`、`lint:package-independence`、`lint:architecture-boundaries`、`lint:arch`、`lint:state-ratchet`、`lint:startup-graph`、`bun run ci`、`bun run contract:golden` 不退化。
5. **回滚**：独立提交 `git revert` 即可；无启动路径改动，回退零行为影响。

### 4.3 A6-4-2 bundled 8 条目分类与元数据收敛（✅ 已实施，独立提交，2026-12-15）

- 新增/归一化内置插件目录分类：3 个模块承载条目（`buddy` / `monitoring` / `media`）从模块定义/描述符派生版本、名称、描述；5 个插件独立条目（`canvas` / `help` / `settings` / `status` / `welcome`）保留在独立清单并标注无模块承载；
- 测试锁定：8 条目无重复、模块承载条目 ⊆ `MODULE_DEFINITIONS`、插件独立条目 ∩ `MODULE_DEFINITIONS` 为空、映射总数 8；
- 不删除 `bundled/*.ts` 类与 `BundledPluginManager` 文件（CD05 观察后再评估）。

### 4.4 A6-4-3 影子注册 / 观察期（✅ 已实施，独立提交，2026-12-15）

- **PluginHost 侧影子存储**：`packages/plugins/src/plugins/host/PluginHost.ts` 新增 `_builtinModuleShadows` + `registerBuiltinModuleShadows / getBuiltinModuleShadow(s) / getBuiltinModuleShadowCount / clearBuiltinModuleShadows`；只保存描述符克隆副本，**不**进入 `PluginRegistry`、**不**调用 `ensureInitialized()`、**不**执行 `onLoad/onReady/onDestroy/onDispose`、**不**注册工具/服务/事件；`destroy()` 同步清空。
- **显式开关**：`app/src/entrypoints/builtinModuleShadowFlag.ts` 解析 `BUILTIN_MODULE_SHADOW`，仅 `observe` / `true` 开启，默认 `off`；`init.ts` 在插件系统初始化后按开关决定是否动态 import 观察模块（关闭时零额外加载、仅一次 env 读取）。
- **对拍观察**：`app/src/entrypoints/builtinModuleShadowObservation.ts` 的 `observeBuiltinModuleShadow()` 登记 70 模块影子描述符，并与真实 `ModuleRegistry.getLifecycleDescriptors()` + `moduleInitializer.getDisabledModuleIds()` 对拍；报告字段含 `shadowCount / registryCount / disabledModuleIds / missingInRegistry / unexpectedRegisteredDisabled / extraInRegistry / mismatches / consistent`；`runBuiltinModuleShadowAtStartup()` 失败只告警、不阻断启动。
- **观察读数（2026-12-15 本地）**：
  - 70 模块影子 vs `ModuleRegistry` 描述符：`consistent=true`（70/70，元数据/依赖/可选依赖/服务声明/钩子位逐项一致）；
  - `modules.disabled: ['docs']` 模拟：`disabledModuleIds=['docs']`、`missingInRegistry=[]`、`consistent=true`；未标记禁用或误注册时可正确报告差异；
  - 默认关闭：`runBuiltinModuleShadowAtStartup()` 返回 `null`、`getBuiltinModuleShadowCount() === 0`、宿主 `_registry`/`_kernelRegistry` 保持 `null`（零副作用）；
  - 启动面：`lint:startup-graph` 未增长（实测 116 文件 / 基线 129）；`contract:golden` 六读数未退化；
  - 诚实边界：本轮对拍不比较 `schedule`（PluginHost SDK 插件适配器暂未携带调度参数；调度权仍归 `ModuleInitializer`，A6-4-4 再处理）。
- **测试**：`app/tests/plugins/builtinModuleShadow.test.ts`（7 例：开关解析、无副作用影子登记、70 模块对拍、disabled 回归、字段漂移/额外条目、默认关、显式 observe）全绿。

### 4.5 A6-4-4 按风险分批切换调度权（✅ batch1 首次切换已实施，2026-12-15；后续批次待推进）

- **batch1 首次切换实施（2026-12-15，独立提交）**：
  - **批次清单**：`app/src/modules/builtinModulePluginHostSwitch.ts` 登记 D5 batch1 共 7 个低风险模块（`analytics` / `diagnostics` / `docs` / `knowledge` / `query` / `streaming` / `workflow`），测试锁定均为 DEFERRED+BATCH、无钩子、不含安全/会话核心；
  - **生命周期端口**：`app/src/modules/builtinModuleLifecyclePort.ts` 定义 `BuiltinModuleLifecyclePort`（`activate(descriptor)` / `deactivate(moduleId)`）+ 注入/解析函数；未注入（`null`）表示回退旧入口（直接 descriptor 钩子）；
  - **ModuleRegistry 路由**：`initialize()` 对已切换模块优先经端口 `activate` 执行 `onReady`，`destroy()` 经端口 `deactivate` 执行 `onDestroy`/`onDispose`；不重复调用 descriptor 钩子；端口抛错按确认的隔离语义 warning 后继续；未切换模块保持直连旧路径；
  - **PluginHost 端口实现**：`app/src/plugins/builtinModuleLifecyclePort.ts` 将 `UnifiedLifecycleDescriptor` 经 `BuiltinModulePluginAdapter` 适配后用 `registerPluginFromSDK` / `unregisterPluginFromSDK` 注册/注销；`init.ts` 在 `pluginSystem.initialize()` 后装配，默认启用，`BUILTIN_MODULE_PLUGIN_HOST_SWITCH=off|false` 时回退旧入口；
  - **适配器失败隔离落地**：`BuiltinModulePluginAdapter` 的 `activate`/`destroy` 内捕获 `onReady`/`onDestroy` 异常并记录 warning，不阻断注册/启动/注销清理；`PluginHost` 第三方插件 fail-fast 不变；
  - **诚实边界**：本轮移交的是**生命周期执行权**（batch1 无钩子，行为等价），调度顺序/状态机/启停过滤/`session` 后置钩子仍由 `ModuleInitializer` 承担；后续批次（含钩子模块、CRITICAL）与旧入口摘除仍待推进；
  - **测试**：`app/tests/plugins/builtinModulePluginHostSwitch.test.ts`（batch1 清单校验、端口路由/未切换直连/无端口回退/端口抛错隔离、真实 PluginHost 端口实现与 ModuleRegistry 联动）与 `builtinModuleAdapter.test.ts` 新增 3 例失败隔离/第三方 fail-fast 测试均通过。
- **batch2 后续低风险切换实施（2026-12-15，独立提交）**：
  - 批次清单扩展 `batch2: ['cli', 'services', 'utils', 'governance', 'skills']`（共 5 个 DEFERRED+BATCH 无钩子模块）；
  - 排除 `session`/`chat`/`bridge`/`runtime`/`tasks` 等核心面、`security`/`permission`/`sandbox` 安全域，以及 `cost`（兼容 `initialize` 未入新契约）、`media`（生命周期由 main.ts 驱动）；
  - 测试更新为分批清单校验（batch1+batch2 共 12 个、无重复、均无钩子），路由/回退/隔离/PluginHost 端口测试全绿；`typecheck`/lint 定向门禁通过。
- **batch3 钩子模块切换实施（2026-12-15，独立提交）**：
  - 批次清单新增 `batch3: ['mail', 'calendar']`（2 个 DEFERRED+ON_DEMAND 钩子模块，均已声明 `onReady`/`onDestroy`）；
  - 钩子失败隔离沿用已确认口径：`BuiltinModulePluginAdapter` 内 catch + warning；`ModuleRegistry` 对已切换模块经端口执行，不重复直连钩子；无端口时回退直连旧入口；
  - 明确排除：`cost`（兼容 `initialize` 未入新契约）、`media`（main.ts 驱动）、`doc`（CRITICAL/security 之外的核心 office 域暂缓）、`security/permission/sandbox`、`session/chat/bridge` 等；
  - 测试补充 batch3 清单/钩子声明校验、mail 端口路由与旧入口回退、真实 PluginHost 端口注册/注销端到端测试；累计 14 个已切换模块（batch1 7 + batch2 5 + batch3 2）。
- **batch4 按需外围模块切换实施（2026-12-15，独立提交）**：
  - 批次清单新增 `batch4: ['buddy', 'chronos', 'daemon', 'delivery', 'lsp', 'voice', 'keybindings', 'acp', 'vim', 'flows', 'auto-reply', 'extensions', 'insights', 'terminal']`（14 个 DEFERRED+ON_DEMAND 无钩子模块）；
  - 累计 28 个已切换模块（batch1 7 + batch2 5 + batch3 2 + batch4 14）；
  - 明确排除并待后续评审：核心/CRITICAL（core/infrastructure/ai/tools/commands/channels/context/config/doc/mcp 等）、安全域（security/permission/sandbox/credentials/oauth/featureflags）、会话/UI 核心（session/chat/bridge/remote/runtime/tasks/agent/ui/ink/memory）、安全相邻 `enterprise`，以及 `cost`（兼容 initialize）、`media`（main.ts 驱动）；
  - 测试补充 batch4 清单/调度与无钩子校验、排除列表校验；共享端口路由/回退/隔离逻辑自动覆盖；定向 26 例测试与定向门禁通过。
- **batch5 CRITICAL 基础/观测层切换实施（2026-12-15，独立提交）**：
  - 批次清单新增 `batch5: ['cache', 'config', 'context', 'error', 'hooks', 'logger', 'monitoring', 'performance', 'gateway', 'infrastructure', 'core', 'modules', 'bootstrap']`（13 个 CRITICAL+BATCH 无钩子模块）；
  - 累计 41 个已切换模块（batch1 7 + batch2 5 + batch3 2 + batch4 14 + batch5 13）；
  - 明确保留：业务/插件/渠道/文档 CRITICAL（`ai`/`tools`/`commands`/`channels`/`plugin-sdk`/`plugins`/`ecosystem`/`sdk`/`doc`）与 `mcp`（遗留 `initialize/destroy`）待后续批次；`session`/`chat`/`bridge`/`remote` 会话核心、所有安全域（security/permission/sandbox/credentials/oauth/featureflags）、`enterprise`/`memory`/UI 核心与 `cost`/`media` 暂不切入；
  - 依赖链验证：`docs` 初始化现按依赖序先经端口激活 `core`/`infrastructure` 再激活 `docs`（测试预期同步更新）；新增 CRITICAL `core` 经真实 PluginHost 端口注册/注销端到端用例；定向 28 例测试与门禁通过。
- **batch6 业务/插件/渠道/文档 CRITICAL 切换实施（2026-12-15，独立提交）**：
  - 批次清单新增 `batch6: ['ai', 'tools', 'commands', 'plugin-sdk', 'plugins', 'channels', 'ecosystem', 'sdk', 'doc']`（9 个 CRITICAL+BATCH 无钩子模块）；
  - 累计 50 个已切换模块（batch1 7 + batch2 5 + batch3 2 + batch4 14 + batch5 13 + batch6 9）；
  - 保留未切换 20 个边界项：安全域 6（security/oauth/permission/featureflags/credentials/sandbox）、会话核心 4（session/chat/bridge/remote）、特殊/遗留 4（cost/media/mcp/enterprise）、核心/UI 边界 6（agent/ink/ui/memory/runtime/tasks）；`mcp`/`cost` 涉及兼容 `initialize/destroy`，`media` 由 main.ts 驱动，需专项迁移后再评估；
  - 测试补充 batch6 清单/调度/无钩子与排除列表校验；定向 29 例测试与门禁通过。
- **batch7 剩余 deferred/on-demand 边界模块切换实施（2026-12-15，独立提交）**：
  - 批次清单新增 `batch7: ['agent', 'ink', 'ui', 'memory', 'runtime', 'tasks']`（6 个无钩子边界模块；`agent`/`runtime`/`tasks` 为 DEFERRED+BATCH，`ink`/`ui`/`memory` 为 DEFERRED+ON_DEMAND）；
  - 累计 56 个已切换模块（batch1–batch7）；剩余 14 个明确不切换：安全域 6（security/oauth/permission/featureflags/credentials/sandbox）、会话核心 4（session/chat/bridge/remote）、遗留/特殊 4（cost/media/mcp/enterprise）；
  - 测试新增 batch7 清单/调度/无钩子与剩余 14 项排除校验，并同步更新前序批次排除断言；定向 30 例测试与门禁通过。
- **batch8 遗留生命周期迁移批次（2026-12-15，独立提交）**：
  - 批次清单新增 `batch8: ['cost', 'mcp', 'media', 'enterprise']`（累计 60 个已切换模块）；
  - **cost**：`ModuleDefinitions.cost.initialize` 迁为统一 `onReady`（原成本跟踪初始化逻辑保持不变，经适配器执行；初始化失败按 onReady 隔离 warning，不再向上抛出）；
  - **mcp**：`ModuleDefinitions.mcp.initialize/destroy` 迁为 `onReady/onDestroy`（保留工具端口注入与 3 秒超时保护；清理失败按 onDestroy 隔离 warning）；
  - **media**：`ModuleDefinitions.media` 新增 `onReady/onDestroy`；`MediaModule` 新增单例 helper `ensureMediaModuleReady()/destroyMediaModule()`（并发/重复调用共享 ready Promise，避免 16 工具与运行期元数据重复注册），经 `@modules/tools` 桶导出；`main.ts initializeMediaModule()` 改为调用 `moduleInitializer.lazyInitializeModule('media')`，不再直接 new MediaModule；`modules.disabled: ['media']` 现按启停语义跳过工具注册；
  - **enterprise**：无钩子 ON_DEMAND 模块，直接纳入生命周期端口；
  - **剩余 10 个不切换**：安全域 6（security/oauth/permission/featureflags/credentials/sandbox）与会话核心 4（session/chat/bridge/remote）；
  - 测试更新：`lifecycleDescriptor.test.ts`/`builtinModuleAdapter.test.ts` 改验 cost/mcp/media 统一钩子形态；`builtinModulePluginHostSwitch.test.ts` 增 batch8 清单/迁移形态/剩余 10 项排除校验；定向测试与 `typecheck`/`lint:arch`/`lint:state-ratchet`/`lint:startup-graph`/`lint:doc-code`/`check:circular` 通过。
- **失败隔离语义已确认（2026-12-15，用户确认）**：
  - **onReady（映射 `activate`）失败 ⇒ 保持现网隔离**：在 `BuiltinModulePluginAdapter` 内捕获并记录 warning，不阻断启动/注册，模块仍视为已初始化/已激活；**不改变** `PluginHost` 对第三方插件的 fail-fast 语义（`registerPluginFromSDK` 仍向上抛错并回收服务/disposer）；
  - **onDestroy（映射 `destroy`）失败 ⇒ 保持隔离**：记录 warning，继续释放 `context.onDispose`、注销 `PluginRegistry`/工具/服务与清理技能，不阻断其余销毁流程；
  - **依据与边界**：`ModuleRegistry` 当前实际实现对 `onReady`/`onDestroy` 均为 `try/catch + logger.warning` 后继续（`ModuleRegistry.ts:238-250, 290-302`）；`module-onready-lifecycle.md` 早期规格写「handleError + 标记 DEGRADED」，但框架层当前并不置 `DEGRADED`（模块内部如 mail/calendar 自行 catch 后可置自身 `DEGRADED`），本阶段以现网实际行为为准、不改写模块内部状态；
  - **onDispose 顺序**：沿用 `PluginHost` 注销顺序 `deactivate → onDispose（LIFO）→ destroy`；当前模块无 `onDispose` 声明，后续若启用单独确认；
  - **待补验证**：A6-4-4 实施时需补 adapter 失败隔离测试（`onReady`/`onDestroy` 抛错不阻断、清理继续）并保持 70 模块对拍与启停回归。
- 仅切换 D5 的低风险批次先行；每批要求 70 模块顺序/分层对拍、启停回归（禁用单域剩余可启动）、`contract:golden` 不退化；
- `security`/`permission`/`sandbox` 不切换；会话核心不切换。

### 4.6 A6-4-5 摘旧入口与删除（✅ 已实施，2026-12-15，分两步独立提交）

- **CD01–CD07 六步核查证据（2026-12-15）**：
  - **CD01 静态/动态/配置**：全仓（排除 node_modules）检索 8 个包装类与 `create*Plugin`：仅命中 `app/src/plugins/bundled/**`、`bundled/index.ts` 转出、文档/历史 specs、`defaultLocaleTimezone.test.ts` 与架构基准/证据台账；无生产 import、无动态 `import()`/字符串拼接加载、无配置注册（catalog 仅元数据字符串）。
  - **CD02 构建/插件/发现入口**：`BundledPluginManager` 唯一运行时实例化点在 `app/src/plugins/index.ts`（A6-4-5a 已摘除）；`PluginHost.initialize()` 的 `bundled.scan()` 只用于 `PluginRegistry` 回退元数据（`path: entryPoint` 字符串，不加载类），`getPlugin` 无内置 id 生产调用；构建变体/目录扫描/第三方插件加载器均不引用这些类；`plugify.ts` 仅是旧包装器开发脚手架（无运行时消费者，已随清理删除）。
  - **CD03 DI/反射/外部协议**：无 DI 容器注册、无装饰器/约定式发现、无 HTTP/IPC/ACP/webhook 入口引用。
  - **CD04 测试/变体/模式**：测试仅 `defaultLocaleTimezone.test.ts` 读取 `SettingsPlugin.ts` 作为语言决策点（已移除该站点）、`bundledPluginCatalog.test.ts` 单测已验证并在删实现时移除；`PluginSystem` 在各运行模式只经 loader/注册表消费，不依赖 bundled 回退元数据；无构建变体开关。
  - **CD05 先摘入口 → 观察 → 再删实现**：① `2fd36e8e8`（A6-4-5a）移除 `app/src/plugins/index.ts` 的 `BundledPluginManager` 注入与 `export * from './bundled'`，`bundled.scan` 返回 `[]`；② 本地观察：`typecheck`、`lint:arch`、`lint:startup-graph`、`lint:doc-code`、`tests/plugins + tests/modules` 通过，生产代码检索仅剩 `bundled/**` 自身与旧 `plugify.ts`；③ 随后独立提交删除实现（A6-4-5b）。
  - **CD06 独立提交 + 回滚**：入口摘除与实现删除分开提交；删除前清单：`app/src/plugins/bundled/{BundledPluginManager,bundledPluginCatalog,BuddyPlugin,CanvasToolPlugin,HelpPlugin,MediaPlugin,MonitoringPlugin,SettingsPlugin,StatusPlugin,WelcomePlugin,index}.ts`、`app/tests/plugins/bundledPluginCatalog.test.ts`、`app/src/scripts/plugify.ts`；可 `git revert` A6-4-5a/A6-4-5b 恢复。
  - **CD07 关键域**：本清理不涉及 security/permission/sandbox/会话恢复/通道工具注册表核心；8 个包装类无仓库内运行时消费者证据如上。
- **同步处理的台账/文档/脚手架**：
  - `.trae/architecture/error-handling-baseline.json`：移除 `SettingsPlugin.ts` 条目（静默 catch 基线合计同步下调 2）；
  - `.trae/architecture/tool-execution-entrypoints.json`：移除 `MediaPlugin.ts`（unreachable）条目；
  - `.trae/architecture/archive/evidence-detail.jsonl` + `fix-evidence-log.jsonl`：从 `HARDCODE-QH2-LOCALE-TZ` 证据清单移除 `SettingsPlugin.ts`（8 → 7），运行 `gen-evidence-views.ts` 重生 `fix-evidence-registry.json` / `修复证据登记.md`；
  - `.trae/architecture/logger-name-baseline.json` + `app/package.json`：随旧脚手架 `plugify.ts` 删除同步清理；`scripts/modules-to-layers.json` scripts 描述同步为 6 个；
  - 文档：`app/docs/开发指南/module-to-plugin-migration.md` 与 `app/docs/插件系统/review-process.md` 改为当前 `BuiltinModulePluginAdapter` + PluginHost/SDK 口径；
  - 保留边界：`packages/plugins` 的 `bundled` 端口类型与 `PluginHostPorts` 仍保留（app 侧注入空 `scan: () => []`），避免无关跨包 API 变更；后续如需收回端口单独立项。

### 4.7 A6-4 收尾验收记录（2026-12-15）

- **切换清单核验**：70 个模块中 60 个纳入 `BUILTIN_MODULE_PLUGIN_HOST_SWITCH_BATCHES`（batch1 7 / batch2 5 / batch3 2 / batch4 14 / batch5 13 / batch6 9 / batch7 6 / batch8 4），无重复、无缺失定义；剩余 10 个为 security 6（`security`/`oauth`/`permission`/`featureflags`/`credentials`/`sandbox`）与 session 核心 4（`session`/`chat`/`bridge`/`remote`），按红线不切换；
- **全量测试**：`bun run test:guarded` → **16537 pass / 42 skip / 1 fail**；唯一失败为预存 `tests/packaging/packageManifests.test.ts`（`app/package.json` 0.3.0 与仓库内共享清单 0.2.0 不一致，与 A6-4 无关）；本次验收同步修复 `tests/core/DIContainerIntegration.test.ts` 的测试隔离（stub `deferredLoader.schedule`，避免 bootstrap 后台延迟加载 media 污染全局工具/元数据登记）；
- **门禁与读数**：`typecheck`、`lint:arch`、`lint:package-independence`、`lint:architecture-boundaries`、`lint:startup-graph`（116 / 基线 129，未增长）、`lint:state-ratchet`、`lint:doc-code`、`check:circular`、`contract:golden`（六读数未退化）通过；既有 A6-4-3 影子观察 70/70 对拍一致；
- **诚实边界**：本轮移交的是 **60 个模块的生命周期执行权（activate/destroy）**；模块调度顺序、状态机、启停过滤与 session 后置钩子仍由 `ModuleInitializer`/`ModuleRegistry` 承担（完整调度权移交不在当前验收范围）；剩余 10 个红线模块与 A6-4-5 保留的 `bundled` 空端口留待专项评审。

### 4.8 剩余红线模块与 bundled 空端口专项评审（2026-12-15）

- **结论 1（剩余 10 红线模块：保持 `ModuleInitializer` 原所有权，不切换 PluginHost）**：
  - 安全域 6：`security` / `oauth` / `permission` / `featureflags` / `credentials` / `sandbox`——按 CD07 安全关键域红线，生命周期/初始化顺序必须与 fail-closed 门禁同源，不能交由插件宿主旁路执行；
  - 会话核心 4：`session` / `chat` / `bridge` / `remote`——会话状态机/审批挂起/恢复链所有权必须唯一（INV-EC-C1/C3/C4），PluginHost 仅持钩子生命周期，移交会造成双所有权；
  - **行动**：维持现状（60/70 已移交，10/70 按红线不切换）；后续若要扩展须先立安全/会话所有权专项，不在本轮推进。
- **结论 2（`bundled` 空端口：保留兼容端口，不删除）**：
  - 现状：`packages/plugins` 的 `PluginHostPorts.bundled` 类型仍在，app 侧 [app/src/plugins/index.ts](../../app/src/plugins/index.ts#L46-L50) 注入空实现 `scan: () => []`；全仓无其他运行期消费者；
  - 裁定：**保留空端口**（跨包 API 稳定、零运行开销、避免无关包契约变更与测试/基线扩散）；若未来做 PluginHost API 清理专项，再按 CD01–CD06 先摘端口类型/注入点、观察后独立提交删除。
- **结论 3（完整调度权）**：调度顺序、状态机、启停过滤与 session 后置钩子继续由 `ModuleInitializer`/`ModuleRegistry` 承担；本轮明确**不**做完整调度权移交（维持 §6 非目标）。

---

## 5. 验收与回滚（汇总）

- **A6-4-1 验收**：适配器单测 + 70 模块投影单测 + `PluginHost` 注册/注销集成测试全绿；现有启动/模块/插件测试无回归；`bun run ci` + `contract:golden` 不退化；
- **行为零变化证明**：生产入口不 import `builtinModulePlugins.ts`；`ModuleInitializer` / `ModuleRegistry` / `PluginHost` 既有调用路径不改；
- **回滚**：每个子阶段独立提交可 `git revert`；A6-4-1 回退只移除新文件与导出，不影响运行；
- **诚实边界**：A6-4-1 只建立适配器与投影契约；在 A6-4-2 之前 `BundledPluginManager` 的 8 条硬编码仍在，A6-4-4 之前模块调度仍由 `ModuleInitializer` 承担。

---

## 6. 非目标与诚实边界

- 不做「一次性把 70 模块执行权交给 `PluginHost`」；
- 不改 `PluginHost` 第三方插件、Python 插件、签名/信任、能力授权与目录扫描语义；
- 不删除 `bundled/*.ts` 与 8 条硬编码（等待分类、观察与 CD05/CD07 证据）；
- 不迁移 `security` / `permission` / `sandbox` 与会话核心；
- 不新增 SDK 伪类别或改变 `pluginCapability` 语义。

---

## 7. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-15 | 初稿：A6-4 分批评审方案（现状与 8 条目映射证据、D1–D5 决策点、A6-4-0 ~ A6-4-5 阶段、验收与回滚） |
| 2026-12-15 | 实施 A6-4-1：新增 `packages/plugins/src/plugins/core/BuiltinModulePluginAdapter.ts`（`BuiltinModuleDescriptor` + `toBuiltinModulePlugin`，`onReady→activate` / `onDispose→context.onDispose` / `onDestroy→destroy`，`onLoad` 不接线、兼容 `initialize/destroy` 不投影）与包出口；新增 `app/src/modules/builtinModulePlugins.ts`（从 `MODULE_DEFINITIONS` 经 `fromModuleDefinition()` 投影 70 模块，未接入启动路径）；新增 `app/tests/plugins/builtinModuleAdapter.test.ts`（6 例：纯映射/缺省值/PluginHost 生命周期顺序/70 模块投影/钩子边界/未知 id fail-fast），`bun test`、`typecheck`、`lint:package-independence` 通过 |
| 2026-12-15 | 实施 A6-4-2：新增 `app/src/plugins/bundled/bundledPluginCatalog.ts`（`MODULE_BACKED_BUNDLED_PLUGINS` 3 条：buddy/monitoring/media 元数据从 `MODULE_DEFINITIONS` 派生；`PLUGIN_ONLY_BUNDLED_PLUGINS` 5 条：canvas/help/settings/status/welcome 静态清单；`createBundledPluginCatalog()`）；`BundledPluginManager.scan()` 改消费分类目录并给 `BundledPlugin` 增加 `moduleBacked` 标记（目录扫描条目为 false）；新增 `app/tests/plugins/bundledPluginCatalog.test.ts`（3 例：分类/单一真源派生与 media 1.1.0/scan 启停统计口径）；未删除 `bundled/*Plugin.ts` 包装类与静态映射绑定 |
| 2026-12-15 | 实施 A6-4-3：`PluginHost` 增影子登记方法（只存克隆副本、不进 PluginRegistry/不执行钩子/不初始化内核服务）；`BuiltinModulePluginAdapter` 增 `cloneBuiltinModuleDescriptor`；`builtinModulePlugins` 增 `createBuiltinModuleDescriptors` 并经模块桶导出；新增 `app/src/entrypoints/builtinModuleShadowFlag.ts`（`BUILTIN_MODULE_SHADOW` 默认 off）与 `builtinModuleShadowObservation.ts`（70 模块与真实 ModuleRegistry + disabled 对拍，报告/日志，默认关零副作用），`init.ts` 仅在显式 observe 时动态加载；新增 `app/tests/plugins/builtinModuleShadow.test.ts`（7 例）；`typecheck` / `lint:arch` / `lint:package-independence` / `lint:architecture-boundaries` / `lint:startup-graph` / `lint:state-ratchet` / `lint:doc-code` / `contract:golden` 通过 |
| 2026-12-15 | 确认 A6-4-4 前置失败隔离语义（用户确认）：`onReady`/`onDestroy` 均保持现网隔离（adapter 内 catch + warning，不阻断启动/销毁；`onDestroy` 仍继续释放 disposer 与注销清理）；不改 `PluginHost` 第三方插件 fail-fast 语义；不改写模块内部状态；`onDispose` 沿用 LIFO 先于 destroy |
| 2026-12-15 | 实施 A6-4-4 batch1 首次切换：新增 `builtinModulePluginHostSwitch.ts`（7 模块清单）与 `builtinModuleLifecyclePort.ts`（端口契约/注入）；`ModuleRegistry` 对已切换模块经端口执行生命周期（未注入端口回退旧入口）；新增 `app/src/plugins/builtinModuleLifecyclePort.ts` 由 `init.ts` 装配（默认启用，`BUILTIN_MODULE_PLUGIN_HOST_SWITCH=off/false` 可回退）；`BuiltinModulePluginAdapter` 落地 onReady/onDestroy 隔离 catch；新增/扩展测试 9 例；`typecheck` / `lint:arch` / `lint:package-independence` / `lint:architecture-boundaries` / `lint:startup-graph` / `lint:state-ratchet` / `lint:doc-code` / `contract:golden` 通过 |
| 2026-12-15 | 实施 A6-4-5 旧入口清理（CD01–CD07）：**A6-4-5a** `app/src/plugins/index.ts` 摘除 `BundledPluginManager` 注入与 `export * from './bundled'`，`bundled` 端口返回空（`2fd36e8e8`）；本地观察通过后 **A6-4-5b** 删除 `app/src/plugins/bundled/**`（8 包装类 + manager + catalog + barrel）、`bundledPluginCatalog.test.ts` 与旧脚手架 `app/src/scripts/plugify.ts`，同步清理 `defaultLocaleTimezone.test.ts`、`error-handling-baseline.json`、`tool-execution-entrypoints.json`、`fix-evidence-log.jsonl`/archive/registry/文档、`logger-name-baseline.json`、`package.json`、`modules-to-layers.json` 及迁移/评审指南；保留 `bundled` 端口空实现；定向测试与全量门禁通过（`lint:*`、`typecheck`、`contract:golden`、`check:circular` 等） |
| 2026-12-15 | 实施 A6-4-4 batch2：`builtinModulePluginHostSwitch.ts` 增 `batch2`（`cli/services/utils/governance/skills`，5 模块）；共享 `ModuleRegistry` 端口路由/回退/隔离逻辑自动覆盖，测试更新为 batch1+batch2 共 12 模块清单与唯一性校验；`typecheck`/`lint:state-ratchet`/`lint:startup-graph`/定向测试通过 |
| 2026-12-15 | 实施 A6-4-4 batch3：`builtinModulePluginHostSwitch.ts` 增 `batch3`（`mail/calendar` 钩子模块，累计 14 个）；测试新增 batch3 清单/钩子校验、mail 端口路由/回退与真实 PluginHost 端口端到端用例；`typecheck`/`lint:arch`/`lint:state-ratchet`/`lint:startup-graph`/`lint:doc-code`/`check:circular` 与 34 例定向测试通过 |
| 2026-12-15 | 实施 A6-4-4 batch4：`builtinModulePluginHostSwitch.ts` 增 `batch4`（14 个 DEFERRED+ON_DEMAND 无钩子外围模块，累计 28 个）；测试新增 batch4 清单/调度/无钩子与排除列表校验；`typecheck`/`lint:arch`/`lint:state-ratchet`/`lint:startup-graph`/`lint:doc-code`/`check:circular` 与 26 例定向测试通过 |
| 2026-12-15 | 实施 A6-4-4 batch5：`builtinModulePluginHostSwitch.ts` 增 `batch5`（13 个 CRITICAL 基础/观测层无钩子模块，累计 41 个；`error` id 使用无插值模板串避 state-ratchet 误报）；更新 docs 依赖链端口激活预期、新增 CRITICAL `core` 真实 PluginHost 端到端测试；`typecheck`/`lint:arch`/`lint:state-ratchet`/`lint:startup-graph`/`lint:doc-code`/`check:circular` 与 28 例定向测试通过 |
| 2026-12-15 | 实施 A6-4-4 batch6：`builtinModulePluginHostSwitch.ts` 增 `batch6`（9 个 CRITICAL 业务/插件/渠道/文档无钩子模块，累计 50 个）；更新测试批次清单/排除列表（安全/会话/cost/media/mcp 等）；`typecheck`/`lint:arch`/`lint:state-ratchet`/`lint:startup-graph`/`lint:doc-code`/`check:circular` 与 29 例定向测试通过 |
| 2026-12-15 | 实施 A6-4-4 batch7：`builtinModulePluginHostSwitch.ts` 增 `batch7`（`agent/ink/ui/memory/runtime/tasks`，累计 56 个）；测试新增 batch7 清单/调度/无钩子与剩余 14 项排除校验；`typecheck`/`lint:arch`/`lint:state-ratchet`/`lint:startup-graph`/`lint:doc-code`/`check:circular` 与 30 例定向测试通过 |
| 2026-12-15 | 实施 A6-4-4 batch8（遗留生命周期迁移）：cost initialize→onReady、mcp initialize/destroy→onReady/onDestroy、media 定义钩子化 + MediaModule 单例 helper（main.ts 改经 `moduleInitializer.lazyInitializeModule('media')` 触发）、enterprise 纳入；累计 60 个模块；更新描述符/适配器/切换测试与文档；剩余 security 6 + 会话核心 4 不切换 |
| 2026-12-15 | A6-4 收尾验收：核验 60/70 切换清单与剩余 10 红线；全量 `test:guarded` 16537 pass / 42 skip / 1 fail（仅预存打包清单版本不一致）；`contract:golden` 六读数不退化、启动面 116/129；修复 `DIContainerIntegration.test.ts` deferredLoader 测试隔离（media 延迟初始化不再跨文件污染全局工具/元数据）；验收记录写入 §4.7 |
| 2026-12-15 | A6-4 剩余专项评审收口（§4.8）：10 个红线模块（security 6 + 会话核心 4）维持 `ModuleInitializer` 所有权；`bundled` 空端口保留兼容（app 注入 `scan: () => []`）；完整调度权明确仍不实施（非目标） |
