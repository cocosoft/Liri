# Liri 基座加固改造方案（「一切皆插件」）

> **状态**：🚧 **主体已实施（2026-12-15 复查更新）**：A0–A6 与 B1–B4 主体均已有独立提交；B4-5 多账户并行入站运行时与生命周期接通已实施（B4-1~B4-5 已实施；每账户独立注册插件实例维持非目标）；A6-2c 六候选评估与 A6-4 剩余 10 红线模块/bundled 空端口专项均已收口（完整调度权移交维持非目标）。本轮复查补漏：B1+ 遗漏的 `dmPolicy ?? 'open'` 兜底（桥接遗留通道 + HTTP 动态注册通道）已统一改走 `resolveChannelDmPolicy` 并扩展回归锁（§3 B1+）；B2 STARTTLS 升级与 IMAP OAuth2（XOAUTH2）已实施并覆盖本地桩测试（§3 B2）；B3 发送路径已统一到 `channels/email`（`SmtpClient` 单一实现 + cc 透传 + 交付面附件白名单复用到 EmailSender/EmailChannel，§3 B3）；2026-12-16 `doc` 接入定义层统一生命周期（后台触发 OfficeCLI 探测不阻塞启动，幂等守卫 + HTTP 懒触发兜底），V-17 两项配置裁定保持不接线（fail-safe）
> **文档性质**：工程方案（可拆单执行；每阶段含改动点 / 验收命令 / 回滚点）
> **输入**：`dev_docs/基座加固与一切皆插件方案-20261214.md`（同轮方向原方案）、`dev_docs/基座加固改造方案-20261214.md`（v1 复验稿）、第二轮评审意见（`E:\PY\Downloads\chat-export-1797259309019-full.md`，2026-12-14）、本轮代码复验
> **落点**：`.trae/specs/base-hardening-and-pluginization-20261214.md`（按 `development-workflow.md` §2.18 入库跟踪；`dev_docs/**` 被 `.gitignore` 排除，只作本地草稿）
> **原则不变**：**先让基座能关、能重组合，再谈搬东西**；安全门留在基座、常开、不可被插件覆盖

---

## 0. 结论先行

1. 原方案对「病灶」的判断是对的（双轨机制、服务枚举封闭、事件总线无改写链、office 抽包半途），**方向可采纳**。
2. 相对 v1 需要 **4 处修正**（前 3 处沿用 v1，第 4 处为本轮新增）：
   - ①「模块完全关不掉」不准确——启动配置已解析 `modules.enabled/disabled`，只是**没有消费面**；
   - ②「P0 都是小改动」不成立——两套机制合一与服务开放都属架构级改动，必须拆阶段；**A2 还需再拆 A2a/A2b**（注销/冲突/开关可先落，命名空间开放后落）；
   - ③「服务开放」漏了**访问控制、注销、所有权与冲突策略**，只放开类型层会造成越权与生命周期泄漏；
   - ④ **A1 接入时序不可照「在 `registerAllModules()` 前 validate」直接实现**——`ModuleRegistry.bootstrap()` 先注册（`:312`）后做环境初始化（`:319`），而 `startup.yaml` 是在环境初始化的 `init()` 里才加载（`init.ts:132`）⇒ 注册时拿不到配置。详见 §2.3.1。
3. 原方案缺少 **禁用语义契约、不可禁用安全清单、状态词汇棘轮、启动面棘轮、验收标准、回滚方案**，以及**把办公/邮件从基座改造中拆成独立 Track**。本文全部补齐。
4. 第二轮评审的 4 条 P0、4 条 P1、小修与 4 项缺口**全部采纳**（逐条落点见 §0.1），并补入本轮复验新发现：**`workflow` 模块拓扑孤儿**（§1.5）、**生命周期钩子空转已有未实施 spec**（`module-onready-lifecycle.md`，§1.5）、**`resolveSender` 修复属契约修正但当前无运行时调用点**（§3 B1 诚实边界）。
5. 建议第一步仍是 **B1（EmailChannel 默认信任，含 `to`→`from` bug）** 与 **A1（把已解析的 `modules.enabled/disabled` 真正接线）** 两个**互相独立**的小提交；A0 审计（含钩子盘点、拓扑盘点）与它们并行。
6. 任何阶段的硬出口：`bun run ci` 全绿 + 既有单测零回归 + 启动面棘轮按规更新（显式确认，不静默刷新基线）+ 双轨不新增 + 删除类改动走 CD01–CD06。

### 0.1 v2 修订摘要（第二轮评审 → 采纳落点）

| 来源 | 条目 | 采纳结论 | 落点 |
|---|---|---|---|
| 评审 P0-1 | `resolveSender` 用 `to` 当发件人且硬编码 `isApproved: true` | **采纳**：B1 扩为三点（`from` 作 `userId`、去 `isApproved: true`、单测断言）；并注明当前无运行时调用点 | §1.5、§3 B1、§6 PR-2 |
| 评审 P0-2 | 生命周期钩子空转（`initialize` 1 处、`onLoad/onReady/onDestroy` 0 处） | **采纳**：A0 增 A0-4 钩子接线盘点；A4 契约对三钩子三选一；并补入已有 spec 交叉引用 | §1.5、§3 A0-4、§3 A4 |
| 评审 P0-3 | A1 验收补「禁用模块不进注册表/状态表」显式断言；`validate()` 在 `registerAllModules()` 前 | **采纳（附时序修正）**：断言照收；`validate()` 时点因配置加载晚于注册而**改写为两段式**（见 §2.3.1） | §2.3.1、§3 A1 |
| 评审 P0-4 | A2 拆 A2a / A2b | **采纳**：A2a（`unregister` + 重复注册 fail-fast + `allowAllPlugins` 默认 `false`，仍用枚举）；A2b（开放 `KernelServiceKey` + manifest `provides` + 命名空间授权） | §2.3 A2a/A2b、§3 A2a/A2b |
| 评审 P1-5 | 门禁写具体脚本名 + 棘轮基线更新命令/文件 | **采纳**：§4 列出 10 个脚本与 3 个基线文件的更新命令；补分阶段必跑命令表 | §4 |
| 评审 P1-6 | B1+ 单独立项 + 15 个命中文件清单 + 开关名/默认值 | **采纳**：B1+ 单列；逐文件勾选清单；开关名 `dmPolicyFallback` 与默认值列入决策点 | §3 B1+、§5-7 |
| 评审 P1-7 | 决策点补 B2 的 IMAP 选型 | **采纳**：新增决策点 6；实测 `packages/channels/package.json` 既无 `imapflow` 也无 `nodemailer` | §5-6、§3 B2 |
| 评审 P1-8 | A3 首个消费方拍板（不二选一） | **采纳**：定为 **system-prompt 片段注入**；`EventBus` 全仓无 `waterfall` 属实 | §3 A3、§5-2 |
| 评审小修-9 | 行数/口径偏差 + 证据索引加「复核方式」列 | **采纳**：订正 800 / 1628 / 1104；「33 个 HTTP handler」改为可复核口径（导出 `handleXxx` 函数数 = 33）；证据索引加复核方式列 | §1.1、§3 A6、附 A |
| 评审缺口-10 | 4 项未能验证 | **已复核写入**：33 个导出 `handleXxx`；无 `imapflow`/`nodemailer`；8 个 `builtin: true`（字段名是 `name`）；`KernelServiceId` 13 项 | §1.1、附 A |
| 本轮新发现-11 | `workflow` 模块拓扑孤儿（70 定义 / 69 顺序 / 69 懒加载） | **新增**：A0 增 A0-5；`isAllModulesInitialized()` 恒 `false` 的影响面列入审计 | §1.5、§3 A0-5 |
| 本轮新发现-12 | 启动时序双路径（内联注入 `initializeEnvironment` vs 管道 Phase 2 加载 `startupConfig`） | **新增**：A0-2 审计范围扩为「配置获取单一口径 + 两条启动路径」；A1 必须先定口径 | §2.3.1、§3 A0-2 |
| 本轮新发现-13 | `resolveSender` 全仓无运行时调用点 | **记录（诚实边界）**：B1 仍修（契约 bug + 防未来消费者），单测直接调用验证 | §3 B1 |

---

## 1. 对原方案的核实与评析

### 1.1 复验为真的论断（证据，2026-12-14 v2 订正）

| # | 原方案论断 | 复验证据 | 结论 |
|---|---|---|---|
| 1 | 模块系统与插件系统是两套 | `app/src/modules/ModuleRegistry.ts`、`ModuleInitializer.ts` 与 `app/src/plugins/index.ts`（`PluginHost` 装配）；两者都写工具注册表（`SdkPluginAdapter.ts:221-256` 的 `registerTools/unregisterTools` 经 `getToolRegistry()`） | ✅ 属实 |
| 2 | `ModuleDefinition` 无 `disabled/enabled` 字段 | `app/src/modules/moduleTypes.ts:31-59` | ✅ 属实 |
| 3 | 70 个模块、静态定义、拓扑序 | `app/src/modules/ModuleDefinitions.ts:21` 起 `MODULE_DEFINITIONS` 共 70 条；`MODULE_INITIALIZATION_ORDER` 共 69 项（`:904-994`，缺 `workflow`，见 §1.5） | ✅ 基本属实（**差 1 个孤儿模块**） |
| 4 | 服务注入锁死在封闭枚举 | `packages/plugins/src/plugins/api/KernelServiceRegistry.ts:19-37` 的 `KernelServiceId` 共 13 项；`register/resolve/grantAccess` 均以枚举为参数类型（`:72-168`） | ✅ 属实 |
| 5 | EventBus 只有广播，无 waterfall | `packages/kernel/src/core/events/EventBus.ts:43-70` 仅 `subscribe/publish/publishAndWait/once/unsubscribe/unsubscribeAll/hasListeners/listenerCount`；全仓搜 `waterfall` → 0 命中 | ✅ 属实 |
| 6 | SDK 分类无 office、无复合能力 | `packages/plugin-sdk/src/plugin-sdk/categories.ts:10-24` 恰 10 个成员（provider/tool/hook/channel/harness/cli_backend/skill/middleware/image_generation/speech） | ✅ 属实 |
| 7 | 第一方插件硬编码 8 个 | `app/src/plugins/bundled/BundledPluginManager.ts:52-117` 恰 8 个 `builtin: true` 条目（字段为 `name`，非 `id`） | ✅ 属实 |
| 8 | office 抽包做了一半 | `packages/office` 存在；`app/src/modules/doc/DocModule.ts` **800** 行、`app/src/modules/doc/api/officeHandlers.ts` **1628** 行（导出 `handleXxx` 函数 **33** 个：`grep '^export (async )?function handle'`），二者均 import `@openliri/office` | ✅ 属实（行数已订正） |
| 9 | EmailChannel 默认信任 open | `packages/channels/src/channels/email/EmailChannel.ts:680` `dmPolicy: 'open' as const`；`:682-686` `resolveSender` 以 `sender['to']` 作 `userId`/`displayName` 且硬编码 `isApproved: true` | ✅ 属实（bug 比原描述更严重） |
| 10 | EmailChannel 无入站能力 | 全文件（**1104** 行）搜 `imap/IMAP/receive/inbound` → 0 命中；`EMAIL_CAPABILITIES.threading=false`（`:648`）；`packages/channels/package.json` 无 `imapflow`、无 `nodemailer` | ✅ 属实 |

### 1.2 需要修正的 4 处判断

#### 修正 1：「模块根本关不掉」→ 准确说法是「配置面已存在，消费面缺失」

- `app/src/bootstrap/StartupYamlLoader.ts:368-381` 的 `mergeModules()` **已经解析** `modules.enabled` / `modules.disabled` 到 `StartupConfig`。
- 但消费面只有日志摘要（同文件 `:546`、`:573-577` 读 `modules.enabled`），`ModuleInitializer` / `ModuleRegistry` / `LazyModuleStrategy` **零消费**。
- 另发现两处配置面弱点（A1 必须一并处理）：
  - `validateConfig()`（`StartupYamlLoader.ts:337-365`）只校验 `mode/version/debug/verbose`，**不校验 `modules.enabled/disabled`**；
  - `mergeModules()` 只对 `Array.isArray(...)` 的值赋值，**非数组静默忽略**（拼错成字符串会静默变成「全启用」）。
- **影响**：A1 不应新建 `ModuleDefinition.disabled` 静态字段（定义是「模块是谁」，禁用是「这次部署怎么跑」，两者混在一起会制造第二个真源），而应**把已有配置面接线**，并新增运行期解析器；解析器对「非数组配置」必须 fail-fast 或由 `validateConfig` 报错并阻断。

#### 修正 2：「P0 三件事都小改动」→ 分级错误，必须拆开

| 原 P0 项 | 实际体量 | 本方案归位 |
|---|---|---|
| 给模块加禁用 | 小（接线 + 解析器 + 单测；但需先解 §2.3.1 时序） | **A1** |
| 两套注册机制合一 | 大（生命周期/依赖/卸载/第三方扫描/映射 70 模块与 8 内置插件） | **A4**，先出 ADR；且先补 A0-4 钩子盘点 |
| 服务枚举 → 开放契约 | 中（含权限控制、注销、冲突、命名空间） | **拆 A2a（小、不改签名）+ A2b（架构级）** |

#### 修正 3：「服务开放」漏了生命周期与权限语义

对 `KernelServiceRegistry.ts` 复验发现：
- **没有 `unregister`**（全文件检索确认）⇒ 插件卸载后服务无法摘除，会留下幽灵服务；
- `register()` 重复注册时**仅 `logger.warning(... overwriting ...)` 然后覆盖**（`:75-79`）⇒ 允许插件覆盖内核服务，是安全缺口；
- 访问控制 `grantAccess(pluginId, KernelServiceId[])`（`:139-147`）与 `resolve(..., pluginId)`（`:96-123`）**类型绑定在枚举上**，放开类型层必须同步把授权模型改成命名空间/通配，否则会默认放开或无法授权；
- `inject` / `injectOptional` 已在 `packages/plugin-sdk/src/plugin-sdk/types.ts:157-172` 与 `PluginManifest`（`:275-279`）存在，但**没有 `provides` 声明** ⇒ 需要补「提供方声明」才能建立依赖拓扑。
- `allowAllPlugins` 全仓仅出现在 `KernelServiceRegistry.ts`（5 处），需确认生产路径无开启点（§5-5）。

#### 修正 4（本轮新增）：A1 的 `validate()` 不能假设「注册前已有配置」

- 现状时序（`app/src/modules/ModuleRegistry.ts:306-327`）：`initRegistry(this)`（`:310`）→ `registerAllModules()`（`:312`）→ `useContainer(container)`（`:314`）→ `initializeEnvironment()`（`:319`）→ `initializeEssentialModules()`（`:323`）→ `scheduleDeferredModules()`（`:326`）。
- 而 `startup.yaml` 是在环境初始化里加载的：`bootT1Pipeline.ts:97-100` 注入的 `initializeEnvironment` 回调 → `entrypoints/init.ts:117` 的 `init()` → `loadStartupConfig()`（`:132`）。
- 且存在**两条启动路径**：
  - 内联路径：`main.ts:1404` → `bootstrapModuleSystem()`（`bootT1Pipeline.ts:86-110`，注入 `initializeEnvironment` + `registerSpis`）；
  - 管道路径：`BootPipelineIntegrator.ts:166-182` 在 **Phase 2 `config:load`** 就已 `loadStartupConfig()` 并写入 `ctx.data('startupConfig')`；Phase 4（`:287-293`）调用 `DIContainer.bootstrap(moduleRegistry, { mode, args, debug, verbose, skipEnvInit })`——**不传 `initializeEnvironment`**（`ModuleRegistry.initializeEnvironment` 无回调则直接 return，`:341`）。
  - `entrypoints/init.ts:72-74` 的 `getStartupConfig()` 目前**零外部调用方**；管道路径的 `ctx.data('startupConfig')` 也未被模块系统读取。
- **结论**：评审 P0-3 的「`validate()` 必须在 `registerAllModules()` 之前」方向正确，但**必须先把启动配置的读取口径统一到两条路径都可达**，再调整注册时序。落实方案见 §2.3.1。

### 1.3 原方案缺口（本方案补齐）

1. **禁用语义契约**：硬依赖冲突怎么处理、可选依赖怎么处理、`MODULE_INITIALIZATION_ORDER` 跳过、按需加载（`requestModule`）不得拉活禁用模块、`destroyAllModules` 逆序跳过、`isAllModulesInitialized` 不能把禁用模块当成未完成。
2. **不可禁用安全清单**：安全门（security/permission/sandbox 等）必须常开、不可被配置禁用、不可被插件覆盖（写进解析器硬校验 + 单测）。
3. **状态词汇棘轮**：`app/src/modules/moduleStateTypes.ts:20-32` 的状态联合是 `'pending' | 'initializing' | 'initialized' | 'error'`。**不要随手加 `'disabled'` 字面量**（会触碰状态登记门禁）；禁用集合独立暴露，确需状态字面量先走登记。
4. **启动面棘轮**：改动落在启动面（`ModuleInitializer`/`ModuleDefinitions`/`ModuleRegistry` 等），任何字节增长必须显式确认后更新基线（项目硬约束）。
5. **已有可复用资产未点出**：`app/src/tools/DependencyGraphScanner.ts`、`DependencyValidator.ts`、`ModuleMigrationTool.ts` 已存在（A0 先读后决定复用，避免重复造轮子）；`packages/hooks/src/hooks/core/HookChain.ts` 已有 before/after/onError 三段式链（**无** `next()` 值改写语义），A3 不应再起第四套；`module-onready-lifecycle.md` 已有 `onReady` 驱动缺失的审计（见 §1.5）。
6. **缺少验证与回滚**：原方案没有每阶段验收判据、单测点、回滚方式。
7. **Track 混装**：办公/邮件缺陷（默认信任、入站缺失等）与「一切皆插件」没有依赖关系，混在 P0 会放大评审与发布风险，应拆 Track B 并允许并行。

### 1.4 对原方案的采纳结论

| 原方案条目 | 结论 |
|---|---|
| 核心判据「删掉一条剩下的还能起吗」 | **采纳**，作为 A6 迁移判据 |
| 安全门留在基座、常开、插件不可覆盖 | **采纳**，且升级为硬校验（A1 不可禁用清单 + A2 内置服务不可覆盖） |
| 依赖图与启动时序审计「未做」的诚实交代 | **采纳**，前移为 A0 前置任务（并扩为「钩子 + 拓扑 + 双路径配置口径」） |
| 「先 SDK 补复合契约再迁 office」 | **采纳**，归入 A6（不在 P0/P1 做） |
| P0/P1/P2 划分 | **修正**为 A1→A6 六阶段（A2 拆 A2a/A2b）+ B 轨 |
| 「加 `ModuleDefinition.disabled` 字段」 | **修正**为接线 `startup.yaml` 的 `modules.enabled/disabled` + 运行期解析器 |

### 1.5 本轮复验新增事实（v2）

1. **`workflow` 模块是拓扑孤儿**
   - `MODULE_DEFINITIONS` 70 条（含 `workflow`，`ModuleDefinitions.ts:683-693`，依赖 `core`，可选 `monitoring`）；
   - `MODULE_INITIALIZATION_ORDER` 69 项（`:904-994`，**无 `workflow`**）；
   - `LAZY_MODULE_STRATEGY`（`packages/kernel/src/core/LazyModuleStrategy.ts:67`）69 键（**无 `workflow`**）；
   - `validateModuleDependencies()`（`ModuleDefinitions.ts:1034-1080`）只查「依赖存在 + 环」，**不查定义是否被顺序表/懒加载表覆盖** ⇒ 孤儿静默通过；
   - `registerAllModules()` 会给全部 70 个定义建 `{ status: 'pending' }` 状态（`ModuleInitializer.ts:92-96`），`workflow` 永不被 `initializeEssentialModules()` / `scheduleDeferredModules()` 初始化 ⇒ `isAllModulesInitialized()`（`:277-284`）遍历 `initializationStates` 时**恒为 `false`**；其运行期消费点见 `ModuleInitializer.ts:508`（启动面探针的 `allInitialized` 字段）。
   - **处置**：A0-5 盘点决定「补登记进 `LAZY_MODULE_STRATEGY`/顺序表」还是「按 CD01–CD06 删除定义」；A1 的 `ModuleEnablement` 不应再叠加新的孤儿容忍，至少对「被禁用/不可用模块」的统计口径必须显式定义。

2. **生命周期钩子空转（且已有未实施 spec）**
   - `ModuleDefinition` 的 5 个钩子字段：`initialize`（`:44`，标注 `@deprecated 由 onLoad 替代`）、`destroy`（`:47`，`@deprecated 由 onDestroy 替代`）、`onLoad`（`:50`）、`onReady`（`:53`）、`onDestroy`（`:56`）；
   - 70 个定义里：`initialize` 仅 **1** 处（`cost`，`ModuleDefinitions.ts:349`），`destroy/onLoad/onReady/onDestroy` **0** 处；
   - `ModuleRegistry.initialize()`（`:189-217`）只调用旧字段 `module.initialize()`（`:212-214`），`destroy()`（`:239-257`）只调用 `module.destroy()`（`:251-254`）；`ModuleInitializer.ts`/`ModuleRegistry.ts` 对 `onLoad/onReady/onDestroy` **引用为 0**；
   - 实例侧：`DocModule`/`MailModule`/`CalendarModule`/`MediaModule` 实现了 `onLoad/onReady/onDestroy` 方法；但全仓 `\.onReady\(` 调用点只有 `main.ts:665`（media）与 `officeHandlers.ts:219`（doc 的 HTTP 状态端点懒触发）；
   - **`mail` / `calendar` 的 `onReady()` 无任何调用方**——已有 spec `.trae/specs/module-onready-lifecycle.md`（2026-10-05 复核曾判 ⛔ 未实施；**2026-12-16 已实施**：`doc`/`mail`/`calendar`/`media` 均接入定义层 `onReady`/`onDestroy`，doc 为后台触发不阻塞启动）；本方案不重复立项，A0-4 负责给出「接线 / 保留不写进契约 / 删除（CD01–CD06）」的三选一建议；
   - 另注意**同名不同物**：`packages/kernel/src/core/di/types.ts:30-42` 与 `ContainerScope.ts:199-236` 也有一对 `onLoad/onReady`，那是 **DI 服务**钩子，不是 `ModuleDefinition` 钩子，A4 统一契约时不得混并。

3. **`resolveSender` 当前无运行时调用点**
   - 全仓（排除 `node_modules`）搜 `resolveSender`：只有接口定义（`channel-contract.ts:88-90`、`IChannel.ts:228`）、各渠道实现、`BaseChannelPlugin.ts:454` 兜底与 1 处测试桩（`app/tests/channels/ChannelRegistry.test.ts:95`），**没有 `resolveSender(` 调用**；
   - 因此 B1 的 `to`→`from` 修复属于**契约正确性修复**（防止未来消费者按错误身份做白名单判断），不能宣称「修了已发生的越权」；验收仍用单测直接调用 `emailChannelPlugin.security.resolveSender(...)` 断言。

---

## 2. 目标态设计

### 2.1 架构原则

1. **一个生命周期内核**：模块与插件最终由同一套生命周期调度（初始化/就绪/释放/依赖拓扑），不再长期双轨。
2. **定义与启停分离**：`ModuleDefinition` 只描述「是什么」；「启用/禁用」属于部署配置（`startup.yaml`）经运行期解析器决定。
3. **服务命名空间契约**：内核服务 `kernel.*`；第三方服务 `plugin.<pluginId>.<name>`；内置服务不可覆盖、不可由插件注册。
4. **事件语义只增不改**：`publish` / `publishAndWait` 的既有语义（`.trae/specs/eventbus-semantics.md`）保持逐字不变；`waterfall` 是独立方法 + 独立语义。
5. **安全门在基座常开**：`security` / `permission` / `sandbox` 等不可禁用、不可被组合文件 patch 替换；准入类链路的异常一律 fail-closed。
6. **配置单一事实源**：扩展现有 `StartupConfig`（`modules` / `plugins` 段）与配置管理器的合并逻辑，不新造第三套配置文件格式；**两条启动路径读取同一份启动配置**（§2.3.1）。

### 2.2 目标态示意

```
┌────────────────────────── 启动配置（startup.yaml：modules / plugins / profile）──────────────────────────┐
│   enabled / disabled 声明（唯一配置源，两条启动路径同源读取）                                                  │
└───────────────────────────────────────┬──────────────────────────────────────────────────────────────┘
                                        ▼
                         ModuleEnablement（运行期解析器：校验 + 不可禁用集 + 依赖一致性）
                                        │
              ┌─────────────────────────┴──────────────────────────┐
              ▼                                                    ▼
   内置模块（ModuleDefinition × 70）                  插件（PluginHost / manifest / 目录扫描）
              └──────────────┬─────────────────────────────────────┘
                             ▼
                 统一生命周期内核（拓扑 / 启停 / onDispose / 热重载）
                     ├─ KernelServiceRegistry（开放命名空间 + owner + unregister + 权限）
                     ├─ EventBus（publish / publishAndWait / waterfall）
                     └─ ToolRegistry（唯一工具注册面）
```

### 2.3 关键接口设计（示意，落地前按仓内规范评审）

**A1 模块启停解析器（新文件，放 `app/src/modules/`，避免循环依赖与触及现有循环基线）**

```ts
export interface ModuleEnablementConfig {
  enabled?: string[];
  disabled?: string[];
}

export interface ModuleEnablement {
  isEnabled(moduleId: string): boolean;
  getDisabledModuleIds(): string[];
  /** 配置解析后、注册前校验：未知 id、enabled∩disabled 冲突、硬依赖被禁、不可禁用集被停用、非数组配置 ⇒ 抛错 fail-fast */
  validate(knownIds: readonly string[]): void;
}
```

规则：
- 优先级：显式 `disabled` > 显式 `enabled` > 默认启用；**同一 id 同时出现在两侧 ⇒ fail-fast**。
- 硬依赖（`ModuleDefinition.dependencies`）被禁用而本模块启用 ⇒ **fail-fast**（不允许启动出一个残基座）。
- 可选依赖（`optionalDependencies`）被禁用 ⇒ 静默跳过该依赖。
- 不可禁用集（v1 最小集）：`core`、`infrastructure`、`modules`、`security`、`permission`、`sandbox`。命中 ⇒ **fail-fast**（不是忽略，避免「以为关掉了其实没关」）。
- 未知 id ⇒ fail-fast（防拼写错误静默失效）。
- **配置类型非法**（`modules.enabled`/`disabled` 不是字符串数组）⇒ fail-fast（`StartupYamlLoader.mergeModules` 现状会静默忽略非数组，A1 解析器必须兜住，或在 `validateConfig` 里报错并由启动链路阻断）。
- 启停只影响「是否注册 / 是否初始化 / 是否可被按需拉活 / 是否计入统计」，**不新增状态字面量**（状态联合保持 4 值）。

**2.3.1 A1 接入时序（v2 修正，开工前必须先读 A0-2 结论）**

问题：现状 `bootstrap()` 先注册（`ModuleRegistry.ts:312`）后做环境初始化（`:319`），而 `startup.yaml` 要到 `init()`（`entrypoints/init.ts:132`）才加载；管道路径则在 Phase 2 已加载并放进 `ctx.data('startupConfig')` 但模块系统读不到（§1.2 修正 4）。

**必须采用的设计（推荐方案）**：
1. **统一配置读取口径**：让 `ModuleRegistry.bootstrap()` 能从**两条路径都可达**的同一来源取得启动配置。候选实现（A0-2 审计后定，二选一）：
   - ① 在 `bootstrap/StartupYamlLoader.ts` 内保存「最近一次 `loadStartupConfig()` 的解析结果」并提供读取函数（两条路径都调用同一 `loadStartupConfig()`，天然同源；注意与 `entrypoints/init.ts:72` 已有的 `getStartupConfig()` 归位，避免同义 API 双轨）；
   - ② 把启动配置通过 `BootstrapOptions` 透传（管道 Phase 2 的 `ctx.data('startupConfig')` → Phase 4 `bootstrap(moduleRegistry, { startupConfig })`；内联路径由 `initializeEnvironment` 后的缓存读取）。
2. **两段式注册/校验**：
   - `registerAllModules()` 仅做**不依赖配置**的静态校验（既有 `validateModuleDependencies()`）与防重入；
   - 把「构建 `ModuleEnablement` → `validate()` → 仅注册启用模块（且只为启用模块建 `initializationStates`）」放到**配置已可用之后**、`initializeEssentialModules()` 之前；
   - 即 `bootstrap()` 顺序调整为：`initRegistry(this)` → `useContainer(container)` → `initializeEnvironment()`（若注入）→ `registerAllModules()`（带启停过滤）→ `initializeEssentialModules()` → `scheduleDeferredModules()`。
   - `useContainer` 提前后，`register()` 仍会在注册时经 `registerWithContainer()` 把模块实例同步进 DI 容器（`ModuleRegistry.ts:104-117`），不会漏同步。
3. **A0-2 必须先验证的三个前置条件**（任一不成立 ⇒ 改用备选方案并在审计报告写明证据）：
   - a. `entrypoints/init.ts` 的 `init()` 不依赖「已注册的模块清单/实例」（若依赖，则改备选：保持注册在前，待配置加载后调用 `ModuleEnablement` 并从注册表/状态表**移除**禁用模块，相当于给 `ModuleRegistry` 增加受控的禁用剔除入口，仅在 `initializeEssentialModules()` 之前调用一次）；
   - b. 管道路径（`BootPipelineIntegrator.ts:287-293`，`skipEnvInit` 不传 `initializeEnvironment`）能拿到 Phase 2 的启动配置；
   - c. 内联与管道两条路径在 A1 改动后均有单测/启动探针对拍（注册集合、初始化集合、`scheduleDeferredModules` 批次一致）。

**消费者接入点（必须全覆盖，缺一处就会出现「禁用后被按需拉活」）**

| 接入点 | 位置 | 行为 |
|---|---|---|
| 注册 | `ModuleInitializer.registerAllModules()`（`ModuleInitializer.ts:66-103`） | 在配置可用后 `validate()`，**跳过禁用模块：不进注册表、不进 `initializationStates`**（见 §2.3.1 时序；若采用备选方案则等价于「注册后、初始化前剔除」） |
| 批量初始化 | `initializeAllModules()`（`:108-140`）、`initializeEssentialModules()`（`:309-336`） | 只遍历启用集合（已注册集合天然不含禁用，双保险） |
| 单模块初始化 | `initializeModule()`（`:145-199`） | 禁用模块调用 ⇒ fail-fast（`MODULE_NOT_REGISTERED` 或显式 `MODULE_DISABLED`，二选一在 ADR/实现内统一） |
| 按需加载 | `LazyModuleStrategy`（`getDeferredModuleIds` :447-456 / `requestModule` :535）与 `ModuleInitializer.requestOnDemandModule()`（`:411-428`） | 禁用模块不得被动态 `import()` 拉活：在宿主侧 `requestOnDemandModule()` 先判 `isEnabled` ⇒ fail-fast；`requestModule()` 本身在内核层不感知启停，不反向依赖 app 层（保持层向） |
| 调度延迟加载 | `scheduleDeferredModules()`（`:375`） | 只对启用模块调度（`getDeferredModuleIds` 结果与启用集合取交集，仍保持原相对顺序） |
| 销毁 | `destroyAllModules()`（`:204-222`） | 逆序，仅销毁已注册/已启用模块 |
| 完成/统计 | `isAllModulesInitialized()`（`:277-284`）、`getStatistics()`（`ModuleRegistry.ts:262-284`） | 禁用模块**不计入**「未初始化」与 `total`（以「注册表里没有它」为自然结果；若走备选方案则所有这些口径必须显式排除禁用集合） |

> 诚实边界：ON_DEMAND 通道当前**全仓无生产调用方**（`requestOnDemandModule`/`requestModule` 零调用，已登记 `TOOLGOV-G-C5`，见 `LazyModuleStrategy.ts:400-406` 与 `.trae/specs/tool-sidecar-isolation.md:487`）⇒ 按需拦截属纵深防御，验收用单测直接调用验证，不宣称「修复了现网按需拉活」。

**A2a 服务注册表硬化（小、不改公开签名，仍用枚举）**

改造 `KernelServiceRegistry.ts`：
- 新增 `unregister(key: KernelServiceId, requesterPluginId?: string): void`（仅 owner 或内核可调用；插件 `dispose` 时自动注销自身提供物）；
- 重复注册同一 key ⇒ **fail-fast**（不再 `logger.warning` 后覆盖；`:75-79`）；
- `allowAllPlugins` 仅限 dev/test，默认 `false`（确认生产无开启点，§5-5）；
- 公开签名与 13 个内置服务行为不变，可单独单测、单独回滚。

**A2b 服务契约开放（架构级，依赖 A2a）**

```ts
/** 内置服务 id 仍是枚举（保留类型提示），但注册/解析接受开放命名空间键 */
export type KernelServiceKey = KernelServiceId | `kernel.${string}` | `plugin.${string}.${string}`;

register<T>(key: KernelServiceKey, instance: T, owner?: { pluginId: string }): void;
unregister(key: KernelServiceKey, requesterPluginId?: string): void;
resolve<T>(key: KernelServiceKey, pluginId?: string): T;
```

硬规则：
- `kernel.*` 只能由内核/宿主注册，插件注册 ⇒ **fail-fast**；
- 插件服务必须形如 `plugin.<自身 pluginId>.<name>`，跨插件同名 ⇒ fail-fast；
- 访问控制改为**命名空间授权**（如 `plugin.acme.*`）与通配匹配；`grantAccess` 接受命名空间；
- manifest 补 `provides?: string[]`（与 `inject/injectOptional` 对称），依赖拓扑按 `provides ↔ inject` 建边，缺失时沿用现有 `serviceRegistered` 响应式挂起等待机制。

**A3 waterfall 语义（`EventBus` 增量，不改既有方法）**

```ts
waterfall<T>(event: string, value: T, options?: {
  /** 出错时是否 fail-closed（准入/策略类必须为 true） */
  failClosed?: boolean;
  timeoutMs?: number;
}): Promise<T>;

type WaterfallHandler<T> = (value: T, next: (nextValue?: T) => Promise<T>) => Promise<T> | T;
```

语义必须写进 `.trae/specs/eventbus-semantics.md`（新增一节）：
- 按**优先级升序**执行；每个 handler 必须 `return await next(...)` 才继续；不调用 `next` ⇒ 短路，直接把其返回值作为最终值；
- handler 抛错：`failClosed=true` ⇒ 整链失败（调用方按拒绝处理）；`failClosed=false` ⇒ 记录日志 + 降级为原值继续（仅用于非安全类观测/增强型链）；
- 单链超时 ⇒ 按 `failClosed` 处置；
- 无监听器 ⇒ 直接返回原值（直通，零成本）；
- 禁止链内重入同一 event（防死循环）；`publish/publishAndWait` 语义**逐字不变**；
- 复用评估：`packages/hooks/src/hooks/core/HookChain.ts:70-99` 是 before/after/onError 三段式、无值改写，**不替代**本方法；结论写进 ADR，禁止出现两套并行的「可改写链」真源。
- **首个消费方已拍板**：**system-prompt 片段注入**（无权限语义、failClosed 争议小）；建议该链 `failClosed=false`（片段注入失败 ⇒ 不注入 + 记日志），准入/安全链若要接入必须单独评审并 `failClosed=true`。

---

## 3. 分阶段改造路线

### Track A — 基座加固（主航道）

#### A0 基线审计与决策（不改行为，先拿全貌）

- **A0-1 依赖图审计**：先读 `app/src/tools/DependencyGraphScanner.ts`、`DependencyValidator.ts`、`ModuleMigrationTool.ts`，能复用则复用，产出四栏表：**可抽 / 需拆 / 不可抽 / 无收益**（覆盖 70 模块 + 关键包依赖，而非只统计引用数）。
- **A0-2 启动时序与配置口径审计**：理清 `init.ts` 的 T1 急切、T2 模式分发、T3 后台批次、按需加载，以及 `MODULE_INITIALIZATION_ORDER` 与 `LAZY_MODULE_STRATEGY` 的对齐约束（见 `ModuleDefinitions.ts:887-903` 的五条规则）；**必须额外产出**：
  - 两条启动路径（内联 `bootT1Pipeline.bootstrapModuleSystem` vs 管道 `BootPipelineIntegrator` Phase 2/4）的配置加载时序图；
  - 验证 §2.3.1 的三个前置条件（a/b/c）并给出结论：采用「调整注册时序」还是「注册后剔除」；
  - 统一启动配置读取口径的具体 API（解决 `entrypoints/init.ts:72 getStartupConfig()` 零调用与 `ctx.data('startupConfig')` 脱节）。
- **A0-3 ADR（决策记录，落盘到 `.trae/specs/`，不得放 `.trae/architecture/` 或 `.trae/rules/` 或 `dev_docs/` 作跟踪落点）**：① A4 收口方向（见 3.A4 两个候选）；② profile 组合配置格式与合并优先级；③ waterfall 各 event 的 failClosed 归属表（含首个消费方 system-prompt 注入的定格）；④ A1 时序选型结论（引用 A0-2 证据）。
- **A0-4 生命周期钩子接线盘点（v2 新增）**：逐字段给出 `ModuleDefinition` 的 `initialize/destroy/onLoad/onReady/onDestroy` 现状与调用点（证据见 §1.5-2，与 `.trae/specs/module-onready-lifecycle.md` 对齐），输出**三选一建议表**（接线 / 保留但不写进 A4 契约 / 删除走 CD01–CD06）；同时列出「DI 服务 `onLoad/onReady`」与「模块钩子」同名不同物的边界。
- **A0-5 模块拓扑一致性盘点（v2 新增）**：核对 `MODULE_DEFINITIONS`（70）↔ `MODULE_INITIALIZATION_ORDER`（69）↔ `LAZY_MODULE_STRATEGY`（69）三者差集，确认 `workflow` 孤儿；评估 `isAllModulesInitialized()` 恒 `false` 的影响面（`ModuleInitializer.ts:508` 等），给出处置建议（补登记 vs 按 CD01–CD06 删除定义），并把「定义-顺序-懒加载三表一致性」写成可复核检查项（考虑纳入 `lint:critical-modules` 或 A0 报告内的复核命令，新门禁需按执行契约 §4.1 四问）。
- **验收**：只产出文档/报告，不改代码；CI 与 golden 读数无变化。
- **回滚**：无需回滚（无代码变更）。

#### A1 模块「能关」（最小可执行切片）

- **前置**：A0-2 给出时序选型结论（§2.3.1）。
- **改动点**：
  - 新增运行期解析器 `ModuleEnablement`（含 `validate()` 与配置类型校验）；
  - 统一启动配置读取口径（§2.3.1 候选 ①/② 择一），贯通 `startup.yaml` 的 `modules.enabled/disabled`（**不新增配置格式**、不改 `ModuleDefinition` 静态定义）；
  - 按 §2.3.1 调整 `bootstrap()` 注册/环境初始化时序（若 A0-2 前置条件不成立则改走「注册后剔除」备选）；
  - 接入 `ModuleInitializer` 六个触点（见 2.3 表）与 `requestOnDemandModule` 按需拦截；
  - `StartupYamlLoader.validateConfig()` 增补 `modules.enabled/disabled` 类型校验（或解析器内 fail-fast，二选一并在实现注释写明）。
- **契约**：见 2.3「规则」。
- **验收（v2 修订，断言逐条可测）**：
  - 单测：默认全启；`disabled` 单模块；`enabled` 白名单；两侧冲突 fail-fast；未知 id fail-fast；硬依赖被禁 fail-fast；可选依赖被禁跳过；不可禁用集 fail-fast；配置非数组 fail-fast；
  - **显式断言（评审 P0-3）**：① `registry.getAllModules()` **不含**禁用模块（同时 `registry.find(disabledId)` 为 `undefined`）；② `getStatistics().total`/`initialized` 与 `isAllModulesInitialized()` **不把禁用模块当未完成**（禁用后其余全初始化时 `isAllModulesInitialized() === true`；若 `workflow` 孤儿尚未处置，用例里只针对「启用的已知集合」断言并在测试注释注明依赖 A0-5 结论）；③ 禁用模块调 `initializeModule()` / `requestOnDemandModule()` ⇒ fail-fast；④ 销毁只按启用模块逆序执行；
  - 时序单测：两条启动路径（内联注入回调 / 管道 `skipEnvInit`）在 `modules.disabled` 配置下注册集合与初始化集合一致；
  - 既有模块初始化测试零回归；`bun run ci` 全绿；
  - **必跑门禁命令（`app/` 下）**：`bun run lint:startup-graph`、`bun run lint:critical-modules`、`bun run lint:state-ratchet`、`bun run lint:arch`、`bun run lint:package-independence`、`bun run lint:architecture-boundaries`、`bun run lint:kernel-surface`、`bun run lint:kernel-alias`、`bun run check:circular`、`bun run contract:golden`；
  - 启动面棘轮：若有 eager 增长，**先确认是否为必需启动依赖**；确需增长才 `bun run lint:startup-graph --update`（基线 `.trae/architecture/startup-graph-baseline.json`）并在提交信息写明理由；不得静默 `--update`；
  - 不新增状态字面量（若评审坚持要 `'disabled'` 状态，先走状态登记，并按 `lint:state-ratchet` 的 `--update --reason` 流程）。
- **回滚**：独立提交；回退该提交即恢复「全部启用」。若涉及 `bootstrap()` 时序调整，同一提交内回退（不拆两提交，避免时序与过滤代码半残）。
- **风险**：`init.ts` 中可能存在**绕过 `ModuleInitializer` 的直接 `import()`**（如模块内的动态 import）。A1 必须先用 grep 全仓确认所有 `import()` 入口，至少保证 `requestModule` 入口受控，绕过点登记为后续项（诚实边界，不假称已完全禁用）。

#### A2a 服务注册表硬化（小改，不开放命名空间）

- **改动点**：`KernelServiceRegistry.ts` 增 `unregister`、重复注册 fail-fast、`allowAllPlugins` 默认 `false`（仍以枚举为键）；`SdkPluginAdapter`/`PluginHost` 的 `dispose` 调 `unregister` 注销自身提供物（若 A2a 阶段插件尚未有 `provides` 声明，则先只对「已由 owner 登记的插件服务」生效，或把 dispose 注销并入 A2b——在实现里二选一并注明）。
- **验收**：单测覆盖「重复注册同名 key ⇒ fail-fast」「`unregister` 后 `resolve` 失败」「非 owner 调 `unregister` 被拒」「`allowAllPlugins` 默认 `false` ⇒ 未授权 resolve 被拒」；现有插件与通道测试全绿。
- **回滚**：独立提交回退；不改内置 13 个服务的现有注册/解析行为。

#### A2b 服务契约开放（命名空间 + provides + 授权）

- **改动点**：`KernelServiceRegistry.ts`（开放 `KernelServiceKey`、`kernel.*` 仅内核可注册、`plugin.<pluginId>.<name>` 归属校验、命名空间授权）、`plugin-sdk` 的 `Plugin`/`PluginManifest` 补 `provides`（`types.ts:157-172`、`:275-279` 附近）、`SdkPluginAdapter`/`PluginHost` 在 activate/dispose 时注册/注销提供物、授权表按命名空间通配。
- **验收**：单测覆盖「插件 A provide → 插件 B inject 成功」「内置服务不可被覆盖」「插件注册 `kernel.*` 被拒」「跨插件同名冲突 fail-fast」「dispose 后服务不可解析且 B 进入挂起/停用」「无授权 resolve 被拒」「命名空间通配授权生效」；现有插件与通道测试全绿；`bun run contract:golden` 不退化。
- **回滚**：守卫开关（默认关闭新开放路径）或独立提交回退；不得改变内置 13 个服务的现有行为。
- **风险**：若有插件在用的 `allowAllPlugins` 测试/开发路径，需确认其仅存在于测试环境，避免生产误开。

#### A3 可改写事件链（waterfall）

- **改动点**：`packages/kernel/src/core/events/EventBus.ts` 新增 `waterfall`（独立方法、独立实现）；`.trae/specs/eventbus-semantics.md` 增补语义；`plugin-sdk` 的 `middleware`/`hook` 类别接到瀑布流（先接线一种）。
- **验收**：单测覆盖顺序、改写、短路、异常 fail-closed/fail-open、超时、无监听器直通、禁止重入；既有 `publish`/`publishAndWait` 语义测试逐字不变；golden 读数无退化。
- **首个消费方（已拍板，不再二选一）**：**system-prompt 片段注入**（failClosed 默认 `false`：失败降级为不注入 + 日志）；不要一次改审批/安全链（安全链的接入必须单独评审 `failClosed=true`）。
- **回滚**：独立提交；不接线则零调用方，零行为变化。

#### A4 两套机制收口（架构级，需 ADR 拍板）

- **前置（v2 新增）**：A0-4 完成生命周期钩子盘点，并对 `onLoad/onReady/onDestroy` 明确**三选一**：**接线 / 保留但不写进统一生命周期契约 / 删除（走 CD01–CD06）**。禁止在 3 个从未被调用的钩子上直接建「统一生命周期内核」。同时对齐 `.trae/specs/module-onready-lifecycle.md` 的结论（mail/calendar `onReady` 无调用方）——它是「先接线」还是「随 A4 统一驱动」由 ADR 定。
- **候选方向**（ADR 二选一，禁止长期双轨）：
  - **方案 1**：模块成为「第一方插件的内部呈现」——70 个 `ModuleDefinition` 适配为内置插件描述符，由 `PluginHost` 统一生命周期与启停（复用其 `onDispose`、依赖、目录扫描）；
  - **方案 2**：`PluginSystem` 能声明模块级依赖——以模块系统为唯一调度入口，插件适配为模块条目。
- **推荐判据**：谁承担「运行时启停 / 热重载 / 卸载 / 第三方扩展」，谁就是内核；从现有能力看（`PluginHost` 已有目录扫描、`onDispose`、依赖管理、签名/信任扫描、`SdkPluginAdapter` 的工具注册/注销），**方案 1 的复用度更高**，但最终结论写入 ADR 并由评审确认。
- **迁移步骤（遵守 CD05 顺序，禁止入口与实现同提交一起删）**：
  1. 定义统一生命周期契约（描述符、`inject/provides`、`onDispose`）；
  2. 模块侧**只读并行适配**（新路径可运行，旧路径仍生效，行为不变）；
  3. 按分类分批切换调度权（先外围低风险类别，后核心）；
  4. 摘除旧调度入口（独立提交）；
  5. 观察期后删除死代码（独立提交，CD01–CD06 全套证据）。
- **验收**：70 模块启动行为与现网一致（模块清单、初始化顺序、就绪时序单测/探针对拍）；`BundledPluginManager` 的 8 硬编码条目与模块映射清晰；`bun run ci` + golden 不退化。
- **回滚**：每步独立提交可回退；切换期保留旧入口作开关回退。

#### A5 profile × patch 组合配置

- **改动点**：扩展现有 `StartupConfig`（`modules` / `plugins` 段）与配置合并逻辑，支持 profile 层叠；**复用**现有配置合并/校验入口，不新建第三套配置读取器。
- **优先级**：默认 < profile < startup.yaml < 环境变量（与现有配置优先级规则一致，需在 ADR 里写成表）。
- **v1 范围**：仅模块/插件启停 + 服务开关；不做 pnpm 级安装/回滚。
- **验收**：层叠合并单测（含冲突与非法值 fail-fast）；配置摘要日志能反映最终生效的启用/禁用清单。
- **回滚**：独立提交；无 profile 时行为与 A1 一致。

#### A6 按审计结果迁移模块（Office 为例）

- **前置**：A0 四栏表 + A1 启停能力 + A2 服务契约 + A4 统一生命周期就绪（A4 已于 2026-12-15 完成 A4-0–A4-4）。
- **A6-1 评审方案（2026-12-15）**：`.trae/specs/a6-1-module-migration-20261215.md`（SDK 类别试点 + Office 归位分批、D1–D4 决策点）；**A6-1-0/1 已实施（2026-12-15）**：能力分类声明（6 模块）+ media 试点（16 工具清单归位 `@openliri/tool-media`）；A6-1-2 Office 归位评审方案已出（`.trae/specs/a6-1-2-office-migration-20261215.md`，mail→calendar→doc 分批）；**A6-1-2a（mail 域）、A6-1-2b（calendar 域）、A6-1-2c（doc API 域 + DocModule 生命周期服务化）与 A6-1-2d（收尾检查）已实施（2026-12-15）**：mail/calendar/doc 业务 handler 迁入 `@openliri/office` 领域服务，app 留 HTTP 薄壳；`DocModule` 生命周期/MCP 协调迁入 `packages/office` 的 `DocLifecycleService`（端口注入），app 仅保留 facade 与 MCP 动态导入适配；A6-1-2d 补齐 office 单域禁用回归测试并通过 `lint:package-independence` 复核；A6-2 分批评审方案已出（`.trae/specs/a6-2-module-migration-20261215.md`）；**A6-2a（`auto-reply` 包化）已实施（2026-12-15）**：`app/src/auto-reply` 迁入 `packages/auto-reply`，app 门面/处理器改经 `@openliri/auto-reply`；**A6-2b（`docs`/`knowledge`/`buddy` 边界收尾）已实施（2026-12-15）**：三域包独立性复核无反向 import、app 仅剩组合根/命令/UI 薄适配，并补三域单域禁用启停回归；**A6-2c 后续批次预审已完成（2026-12-15）**：`diagnostics`/`delivery`/`lsp`/`remote`/`acp`/`insights` 6 项均暂不单独拆包，消费者/层归属证据与待拍板项见 `.trae/specs/a6-2-module-migration-20261215.md` §4.3（`lsp` 清理评估、`acp` 层归属、`insights` 占位评估）；**A6-2d 收尾检查已完成（2026-12-15）**：A6-2 全部收口（45 packages / 23 拆包模块，无 SDK 伪 `pluginCapability`）；**A6-4 分批评审方案已出（`.trae/specs/a6-4-plugin-host-module-adapter-20261215.md`，A6-4-0 盘点与 D1–D5 决策点）**：先落「统一生命周期描述符 → SDK `Plugin`」适配器与 70 模块投影（**A6-4-1 已实施 2026-12-15**：`BuiltinModulePluginAdapter` + `builtinModulePlugins` 投影，未接启动路径、不切调度权），再做 bundled 8 条目分类与元数据收敛（**A6-4-2 已实施 2026-12-15**：`bundledPluginCatalog` 分 3 模块承载 + 5 插件独立，模块承载元数据派生自 `MODULE_DEFINITIONS`，未删除旧包装类），再落 shadow 登记与观察（**A6-4-3 已实施 2026-12-15**：`PluginHost` 影子存储 + `BUILTIN_MODULE_SHADOW=observe` 显式开关 + 70 模块/disabled 对拍报告，默认关零副作用），并按风险分批切换生命周期执行权（**A6-4-4 batch1 已实施 2026-12-15**：`analytics/diagnostics/docs/knowledge/query/streaming/workflow` 7 个低风险模块经 `BuiltinModuleLifecyclePort` 交由 `PluginHost` 执行，`BUILTIN_MODULE_PLUGIN_HOST_SWITCH=off/false` 可回退旧入口，调度顺序/状态/启停仍由 `ModuleInitializer` 承担）；**A6-4-5 旧入口清理已实施（2026-12-15）**：先摘 `app/src/plugins/index.ts` 的 bundled 入口（`2fd36e8e8`），观察后删除 `app/src/plugins/bundled/**`（8 个包装类 + manager + catalog）与旧脚手架 `plugify.ts`，同步清理 error-handling/tool-governance/修复证据/logger 基线、文档与测试引用；保留 `bundled` 端口空实现；**A6-4-4 batch2–batch8 已实施（2026-12-15）**：batch2 `cli/services/utils/governance/skills`、batch3 钩子 `mail/calendar`、batch4 14 个 on-demand 外围模块、batch5 13 个 CRITICAL 基础/观测层、batch6 9 个 CRITICAL 业务/插件/渠道/文档无钩子模块（`ai/tools/commands/plugin-sdk/plugins/channels/ecosystem/sdk/doc`）、batch7 6 个 deferred 边界模块（`agent/ink/ui/memory/runtime/tasks`）、batch8 遗留生命周期迁移（`cost` initialize→onReady、`mcp` initialize/destroy→onReady/onDestroy、`media` 定义层钩子化 + 单例 helper、`enterprise` 纳入）；累计 60 个模块经 `BuiltinModuleLifecyclePort` 移交 PluginHost 生命周期执行；剩余 10 个（security 域 6 + session/chat/bridge/remote 会话核心 4）按红线不切换。**A6-4 收尾验收完成（2026-12-15）**：全量测试 16537 pass / 42 skip / 1 fail（仅预存打包清单版本不一致），`contract:golden` 六读数不退化，启动面 116/129，60/70 切换清单核验一致；调度顺序/状态/启停仍在 `ModuleInitializer`（完整调度权移交不在本轮范围）。
- **顺序**：
  1. SDK 已有类别的模块（`image_generation` / `speech` / `cli_backend` / `provider` / `skill`）；
  2. **SDK 补复合能力契约**（`categories.ts:14-24` 增加 office 或复合能力声明）→ 再迁 office：`DocModule.ts`（**800** 行）里的 MCP 直连/降级/健康检查与 `officeHandlers.ts`（**1628** 行、**33 个导出 `handleXxx` 函数**；复核口径 `^export\s+(async\s+)?function\s+handle\w+`）归位；**A6-0（已实施 2026-12-15）**：SDK `PluginCategoryCapability` 增 `office`（`composite: true`，`IOfficePlugin`），`packages/plugins` 的 `PluginCapability`/`PLUGIN_CATEGORIES` 同步增 `office`；office 模块本体迁移仍待 A4 统一调度就绪；
  3. 最后才是强耦合面（`tools` 注册表 / `session`）；**`security`/`permission`/`sandbox` 永不移出基座**。
- **判据**：每一项迁移都要回答「把它禁用后，剩下的是否还能起来、起不来是不是缺失依赖的显式报错」。
- **验收**：每迁一个模块，单测 + 启停开关实测 + CI 全绿；删除旧实现前走 CD01–CD06。

---

### Track B — 办公 / 邮件通道（独立，不阻塞 Track A）

> 与基座改造无依赖关系；可并行，但**不得与 Track A 混在同一提交**。

| 编号 | 事项 | 证据/位置 | 优先级 |
|---|---|---|---|
| **B1** | EmailChannel 默认信任收紧（**三点，见下**） | `packages/channels/src/channels/email/EmailChannel.ts:678-687` | 最高（安全默认值） |
| **B1+** | 系统性默认值复查（单独立项，见下） | `setupChannels.ts:636` + 15 个文件 | 高（B1 之后单列） |
| **B2** | 邮件入站完整性：IMAP 收件（**选型已定 ANNEX ADR-005：内置 `net/tls` 自实现**）、按 `messageId` 幂等去重、线程关联（`Message-ID` / `In-Reply-To` / `References` 回填）。**B2-1/B2-2 已实施 2026-12-15**：`email/imapClient.ts`（`fetchImapInbox`/解析/去重/线程工具）+ `EmailChannel` 轮询入站适配器（去重/线程回填、可配轮询间隔）+ 本地 TCP 桩测试；**STARTTLS 升级已实施 2026-12-15**：`ImapConfig.starttls` 显式启用、动态 tag 顺序（STARTTLS → TLS 升级 → LOGIN/SELECT/FETCH）、`EmailChannel` 透传 `imapStartTls`，本地双连接桩覆盖升级与拒绝 fail-fast；**OAuth2 已实施 2026-12-15**：IMAP `authMethod:'oauth2'` + `accessToken` 走 `AUTH XOAUTH2`（失败 SASL 挑战回空行收口），`EmailChannel` 透传 `imapAuthMethod`/`imapAccessToken`，本地桩覆盖成功/失败/缺 token | `EmailChannel.ts` 1104 行无 inbound；`EMAIL_CAPABILITIES.threading=false`（`:648`） | 高 |
| **B3** | 发送实现统一到 `channels/email`：附件白名单冲突、`cc` 透传、HTML 正文，去重 `EmailChannel` 与 OfficeMail 两处发送路径。**B3-1 已实施 2026-12-15**：`EmailSendArgs` 增 `cc`/`htmlBody`，`MailSendTool` 透传 `cc`（原丢参），`EmailSender` 经 `buildSmtpEnvelope` 统一映射 `cc/html`；**B3-2 已实施 2026-12-15**：SMTP 发送收敛到 `channels/email/smtpTransport.ts`（`SmtpClient` 单一实现，支持 LOGIN/XOAUTH2 + `cc` 信封/头部），`EmailSender` 删除 nodemailer 发送路径改经该客户端（OAuth2 使用静态 `accessToken`，refreshToken 自动刷新仍属后续项）；附件白名单统一为 infra `validateDeliveryAttachmentPath`（交付面 `~/.pyapp/{output,downloads,attachments}` + realpath），`EmailSender` 与 `EmailChannel` 本地附件/图片均经同一校验（面外拒绝） | 原方案已列，实施前需重新定位 `EmailSender.ts` 现状（行号可能漂移，属待复核线索） | 中 |
| **B4** | 通道按账户参数化（多账户模型）。**B4-1 已实施 2026-12-15**：`EmailSendArgs.accountId?` + `selectEmailAccount`（缺省第一账户、按 id/user 匹配、未知 fail-fast）；**B4-2 已实施 2026-12-15**：`mail:send` 工具参数与 HTTP `sendMailFromApi` 透传 `accountId`（并补 `cc`/`htmlBody` 透传）；**B4-3 已实施 2026-12-15**：`saveMailConfig` 带 `accountId` 时按多账户 upsert（保留其它账户，缺省仍保持旧清空语义）；**B4-4 已实施 2026-12-15**：邮件通道支持 `accounts` 多账户配置 + `activeAccountId` 选择（SMTP 连接与 IMAP 轮询均按选中账户参数化，未知账户 fail-fast）；**B4-5 已实施 2026-12-15**：`EmailChannel` 多账户并行运行时 —— 每个启用账户独立 IMAP 轮询实例（独立去重/在途守卫/错误隔离，`rawPayload.accountId` 标注来源账户），`onConnect/onDisconnect` 接通入站生命周期（显式 IMAP 配置才启动，SMTP-only 不空转），多租户实例内同样按账户并行；诚实边界：通道出站仍用选中账户（按账户发送走 B4-2 `accountId`），每账户独立注册插件实例不在本批 | 同上 | 中 |
| **B5** | office 模块职责剥离（文档/邮件/日历/进程管理的边界）——并入 A6 的迁移批次，不单独立项 | `ModuleDefinitions.ts:851-884` 三条定义均为 `ModuleCategory.OFFICE` | 随 A6 |

**B1（v2 修订为三点）**：
1. `dmPolicy: 'open'` → `'allowlist'`（`:680`）；
2. `resolveSender` 去掉硬编码 `isApproved: true`（`:685`），改为按白名单/发件人地址分级；
3. **以发件人地址（`from`）而不是收件人地址（`to`）作为 `userId` / `displayName`**（`:683-684` 现取 `sender['to']` 是 bug）。

**B1 验收**：
- 单测断言 `resolveSender({ from: 'a@x.com', to: 'b@y.com' })` 返回 `userId === 'a@x.com'`（**不是** `to`）；
- 默认 `allowlist` 下白名单外发件人被拒、白名单内放行、`isApproved` 不再无条件为 `true`；
- 涉及现有通道/路由测试的预期同步更新；CI 全绿；
- **诚实边界**：`resolveSender` 当前全仓无运行时调用点（§1.5-3），本项属契约修复，验收以单测直接调用 `resolveSender` 为准，不宣称「修复了已发生的越权」。

**B1+（单独立项）**：

- 范围：`packages/channels/src` 下 `dmPolicy: 'open'` 实测 **15 个文件**（逐文件勾选评估；`PlatformAdapterBridge` 不是 Channel，处理方式单列）：
  - [x] `email/EmailChannel.ts`（B1 已处理）
  - [x] `googlechat/GoogleChatChannel.ts`
  - [x] `irc/IrcChannel.ts`
  - [x] `line/LineChannel.ts`
  - [x] `matrix/MatrixChannel.ts`
  - [x] `mobile/MobileChannel.ts`
  - [x] `msteams/MSTeamsChannel.ts`
  - [x] `nostr/NostrChannel.ts`
  - [x] `platform/PlatformAdapterBridge.ts`（非 Channel，单列评估；同步收紧 allowlist）
  - [x] `qq/QQChannel.ts`
  - [x] `slack/SlackChannel.ts`
  - [x] `sms/SmsChannel.ts`
  - [x] `webhook/WebhookChannel.ts`
  - [x] `yuanbao/YuanbaoChannel.ts`
  - [x] `zalo/ZaloChannel.ts`
- 另 `packages/channels/src/channels/setupChannels.ts:636`：`policy: plugin.security?.dmPolicy ?? 'open'`——兜底同样是 `'open'`；
- 兼容开关（**B1+ 实施 2026-12-15，含复查补漏**）：环境变量 `LIRI_DM_POLICY_FALLBACK`（默认 `'allowlist'`，可显式设 `open|pairing|allowlist` 兼容回退），单点出口 `packages/channels/src/channels/dmPolicyFallback.ts`；`setupChannels.ts` 未声明 `security.dmPolicy` 时改走该兜底（不再硬编码 `'open'`）；15 个渠道已逐文件收紧为 `allowlist`/显式声明。**复查补漏（2026-12-15）**：`ChannelBridgeAdapter.ts`（桥接遗留通道）与 `app/src/infrastructure/http/handlers/channel-handlers.ts`（动态注册通道入站）此前仍残留 `legacy.security?.dmPolicy ?? 'open'` / `plugin.security?.dmPolicy ?? 'open'`，现统一改走 `resolveChannelDmPolicy(...)`（`@modules/channels` 桶导出），并把回归锁 `app/tests/channels/dmPolicyDefaults.test.ts` 扩展到 `app/src` 的 `dmPolicy ?? 'open'` 兜底扫描；移动端网关 `dmPolicy: { policy: 'open' }` 属设备 token 鉴权后的受信接入（传输层认证），保留并注明边界。

**B2 前置**：IMAP 选型未定（内置 `net/tls` 自实现 vs 引入 `imapflow`，后者涉及新增运行时依赖、打包体积与 `lint:license` 影响）——进入 §5 决策点 6，先出 ADR 再开工。

---

## 4. 门禁与硬约束（与仓内规则对齐）

### 4.1 具体门禁、基线与更新方式

| 约束 | 要求 | 基线文件 / 更新命令（`app/` 下运行） | 适用阶段 |
|---|---|---|---|
| **CI 全绿** | `bun run ci` 全部通过（含 `lint:arch`、`lint:models`、`lint:gate-parity`、`lint:tool-risk` 等） | — | 全部 |
| **golden 读数** | `bun run contract:golden` 不退化（棘轮只许变好） | `scripts/lib/goldenReadings.ts` | A2b/A3/A4 及每个行为变更 |
| **循环依赖基线 0** | 新增文件不得引入 `madge --circular` 环（参考 `moduleStateTypes.ts` 的拆法） | `bun run check:circular` | A1 起全部 |
| **启动面棘轮（eager 图）** | 启动期 eager 文件/依赖增长会被拦；确需增长须**显式确认**后更新基线并在提交信息写明理由 | `bun run lint:startup-graph`；基线 `.trae/architecture/startup-graph-baseline.json`；更新 `bun run lint:startup-graph --update` | A1/A4 |
| **CRITICAL 模块棘轮** | 新模块默认 DEFERRED；把模块提进启动面需登记理由 | `bun run lint:critical-modules`；基线 `.trae/architecture/critical-modules-baseline.json`；更新 `bun run lint:critical-modules --update` | A1/A4 |
| **状态字面量棘轮** | 不新增 `'disabled'` 等未登记状态字面量；确需新增先走状态登记，再更新基线 | `bun run lint:state-ratchet`；基线 `.trae/architecture/state-literal-baseline.json`；更新 `bun run lint:state-ratchet --update --reason "<收编理由>"`（**缺理由即拒**） | A1/A4 |
| **内核表面** | 内核新增导出须归入 allowlist 能力域 | `bun run lint:kernel-surface`；清单 `.trae/architecture/kernel-surface-allowlist.json` | A2a/A2b/A3 |
| **架构/独立/边界/别名** | 层向、包独立、边界与别名门禁 | `bun run lint:arch`、`bun run lint:package-independence`、`bun run lint:architecture-boundaries`、`bun run lint:kernel-alias` | 全部 |
| **CS01 归一化** | 新增前先查已有：配置合并、解析器、依赖图扫描、HookChain、pluginTrust/pluginSignature 均先查后复用 | — | 全部 |
| **CS02 状态字面量** | 不新增未登记状态字面量；禁用集合独立暴露 | 见状态棘轮 | A1/A4 |
| **CD01–CD06** | 任何删除（旧调度入口、死代码、旧注册表、孤儿模块定义）必须先摘入口 → 观察 → 再删；独立提交；保留回滚路径；关键模块（security/permission/sandbox）禁止以「静态零引用」为删除依据 | — | A4/A6/B3/A0-5 |
| **执行契约 §4.1** | 新增不变量/门禁必须回答四问（是不变量还是实现？是否已有覆盖？失效信号与退役条件？能否用读数替代？） | — | A0/A4 若需立新规则 |
| **测试隔离** | 测例显式使用 `LIRI_HOME` / `LIRI_DATA_DIR` 分桶路径，不触碰生产数据；环境变量改动在 `afterAll` 恢复 | — | 全部 |
| **提交粒度** | 每阶段独立可回滚提交，提交信息写明依据；Track A 与 Track B 不混提 | — | 全部 |
| **双轨禁止** | 迁移期允许「并行适配但新旧同源」，不允许长期维护两套独立实现/两套配置真源 | — | A4/A5 |

### 4.2 分阶段必跑命令（`app/` 下）

| 阶段 | 必跑命令 |
|---|---|
| A0 | 无代码变更；`bun run ci` 确认未动 |
| A1 | `bun run lint:startup-graph`、`bun run lint:critical-modules`、`bun run lint:state-ratchet`、`bun run lint:arch`、`bun run lint:package-independence`、`bun run lint:architecture-boundaries`、`bun run lint:kernel-surface`、`bun run lint:kernel-alias`、`bun run check:circular`、`bun run contract:golden`、`bun run ci` |
| A2a | `bun run lint:kernel-surface`、`bun run lint:architecture-boundaries`、`bun run lint:arch`、`bun run check:circular`、`bun run ci` |
| A2b | 同上 + `bun run contract:golden` |
| A3 | `bun run lint:kernel-surface`、`bun run lint:arch`、`bun run check:circular`、`bun run contract:golden`、`bun run ci` |
| A4 | 全套 `bun run ci` + `bun run lint:startup-graph` + `bun run lint:critical-modules` + `bun run contract:golden` |
| A5 | `bun run lint:arch`、`bun run ci` |
| A6 | 每迁一个模块：`bun run ci` + `bun run contract:golden` + 启停开关实测 |
| B1 | `bun run ci`（含通道相关测试）+ B1 单测 |
| B1+ | 逐渠道：`bun run ci` + 各渠道单测 |

---

## 5. 待确认的决策点（拍板后再开工）

1. **A4 收口方向**：方案 1（模块适配为内置插件，由 `PluginHost` 统一生命周期）还是方案 2（插件适配为模块）？建议先做 A0-3 ADR 再定；同时由 A0-4 决定三个空转钩子的三选一。
2. **waterfall 的 fail-closed 范围**：准入/策略/安全类默认 fail-closed 是否成立？各 event 归属表由谁评审定稿？首个消费方已定为 system-prompt 片段注入（建议该链 `failClosed=false` 降级为不注入），请确认。
3. **禁用入口范围**：v1 只支持 `startup.yaml`，还是同步加 API/UI（涉及前端与权限，成本更高）？建议 v1 仅启动配置。
4. **Track B 排期**：B1（EmailChannel 默认信任，含 `to`→`from` + 去 `isApproved: true`）是否作为安全修复立即插队单独提交（建议是，与基座改造零耦合）？
5. **`allowAllPlugins`**：确认生产路径不存在开启点（若有，需先清理再用 A2a/A2b）。
6. **B2 的 IMAP 选型（已定稿 ADR-005）**：采用内置 `net/tls` 自实现最小 IMAP 客户端（不引入 `imapflow`/`nodemailer`）；B2-1 已实施（`packages/channels/src/channels/email/imapClient.ts` + 本地 TCP 桩测试）；入站适配器接线与 STARTTLS/OAuth 为后续项。
7. **B1+ 兼容开关（v2 新增）**：开关名 `dmPolicyFallback` 与默认值（建议默认 `'allowlist'`，兼容期可显式设 `'open'`）是否接受？`PlatformAdapterBridge` 是否随 B1+ 一起改？

---

## 6. 建议的第一步（最小可执行 PR）

| PR | 范围 | 提交建议 | 回滚 |
|---|---|---|---|
| **PR-1（A1）** | 先落 A0-2 的时序结论 → `ModuleEnablement` 解析器 + 统一启动配置读取口径 + `ModuleInitializer` 六触点 + `requestOnDemandModule` 拦截 + 配置类型校验 + 单测（含 v2 显式断言） | 独立提交，提交信息注明「接线既有 `modules.enabled/disabled` 配置面」；时序调整与过滤逻辑同提交 | `git revert` 单提交 |
| **PR-2（B1）** | EmailChannel：`dmPolicy` → `'allowlist'`；`resolveSender` 改用 `from` 作 `userId`/`displayName`、去硬编码 `isApproved: true`、按白名单分级；单测断言 `userId === 发件人地址` 且白名单外拒绝 | 独立提交（安全修复） | `git revert` 单提交 |
| **PR-3（A0）** | 依赖图审计报告 + 启动时序与配置口径审计（含两条路径与前置条件 a/b/c）+ **A0-4 钩子盘点** + **A0-5 拓扑一致性盘点** + ADR 初稿（无代码变更） | 文档提交（落 `.trae/specs/`） | 无需回滚 |

PR-1 与 PR-2 可并行、互不阻塞；PR-3（A0）与 PR-1 可并行，但 PR-1 的时序选型以 A0-2 结论为准（若并行，先出 A0-2 的短结论再动 PR-1）。**A4 在 ADR 定稿并评审前不写代码。**

---

## 附 A：证据索引（本方案引用均已复验，2026-12-14 v2 订正）

| 主题 | 路径:行号（2026-12-14 复验） | 复核方式（口径/命令） |
|---|---|---|
| 模块定义接口（无 disabled/enabled；5 个钩子字段） | `app/src/modules/moduleTypes.ts:31-59`（钩子 `:43-56`） | Read 该段 |
| 模块状态词汇（4 值，受状态棘轮约束） | `app/src/modules/moduleStateTypes.ts:20-32` | Read 该段 |
| 模块注册表 | `app/src/modules/ModuleRegistry.ts:104-117`（register）、`:189-217`（initialize，只调 `module.initialize()` :212-214）、`:239-257`（destroy，只调 `module.destroy()` :251-254）、`:262-284`（getStatistics） | Read / Grep 方法名定位 |
| `bootstrap()` 时序（先注册后环境初始化） | `app/src/modules/ModuleRegistry.ts:306-327`（registerAllModules :312、initializeEnvironment :319、initializeEssentialModules :323、scheduleDeferredModules :326） | Read 该段 |
| 模块初始化器（注册/初始化/销毁/完成判定/按需） | `app/src/modules/ModuleInitializer.ts:66-103`、`:108-140`、`:145-199`、`:204-222`、`:277-284`、`:309-336`、`:375`、`:411-428`；`isAllModulesInitialized` 消费点 `:508` | Grep 方法声明行号 |
| 70 个模块定义 / 顺序表 69 项 / 对齐规则 | `app/src/modules/ModuleDefinitions.ts:21`、`:887-903`、`:904-994`；`workflow` 定义 `:683-693`；`cost.initialize` `:349`；`validateModuleDependencies` `:1034-1080`（不查顺序/懒加载覆盖） | `$(head 到 MODULE_INITIALIZATION_ORDER 前) 统计 ^    id: '…'` = 70；顺序表计数 = 69；差集 = `workflow` |
| 办公三模块定义 | `app/src/modules/ModuleDefinitions.ts:851-884` | Read 该段 |
| 启动配置解析 `modules.enabled/disabled` | `app/src/bootstrap/StartupYamlLoader.ts:368-381`（mergeModules）、`:337-365`（validateConfig 不验 modules）、`:515-560`（loadStartupConfig）；仅日志消费 `:546`、`:573-577` | Read 该段 |
| 环境初始化里加载 startup.yaml | `app/src/entrypoints/init.ts:117` 起、`:132`（loadStartupConfig）、`:55`（`_startupConfig`）、`:72-74`（`getStartupConfig`，零调用） | Read / Grep `loadStartupConfig` |
| 两条启动路径 | 内联：`app/src/bootstrap/bootT1Pipeline.ts:86-110`（`:97-100` 注入 initializeEnvironment）；管道：`app/src/bootstrap/pipeline/BootPipelineIntegrator.ts:166-182`（Phase 2 加载 startupConfig 入 ctx.data）、`:287-293`（Phase 4 传 `skipEnvInit`，无 initializeEnvironment） | Read 两段 |
| DIContainer 启动与 DI 服务钩子（同名不同物） | `packages/kernel/src/core/di/DIContainer.ts:297-342`；`packages/kernel/src/core/di/types.ts:30-42`；`packages/kernel/src/core/di/ContainerScope.ts:199-236` | Grep `onLoad|onReady` |
| 模块 `onReady` 驱动缺失（已有审计） | `.trae/specs/module-onready-lifecycle.md`（状态：2026-12-16 已实施；当年基线调用点：`app/src/main.ts:665`（media）、`app/src/modules/doc/api/officeHandlers.ts:219`（doc 懒触发，作为兜底保留）） | Grep `\.(onLoad|onReady|onDestroy)\(` |
| 模块加载分级与按需加载 | `packages/kernel/src/core/LazyModuleStrategy.ts:67`（`LAZY_MODULE_STRATEGY` 69 键，无 workflow）、`:436-441`、`:447-456`、`:462-471`、`:535`；零生产调用登记 `:400-406` | Read / Grep |
| EventBus 现有语义 | `packages/kernel/src/core/events/EventBus.ts:43-70`；全仓 `waterfall` 0 命中 | Grep |
| HookChain 三段式（无 next 改写） | `packages/hooks/src/hooks/core/HookChain.ts:70-99` | Read 该段 |
| KernelServiceId 13 项 / register / resolve / 授权 / 无 unregister | `packages/plugins/src/plugins/api/KernelServiceRegistry.ts:19-37`、`:72-88`（重复注册仅 warning 覆盖 :75-79）、`:96-123`、`:139-168`；`allowAllPlugins` 全仓仅此文件 | Read / Grep |
| Plugin SDK 分类 10 项（无 office/复合） | `packages/plugin-sdk/src/plugin-sdk/categories.ts:10-24` | Read 该段 |
| Plugin/Manifest 的 inject 字段（无 provides） | `packages/plugin-sdk/src/plugin-sdk/types.ts:157-172`、`:275-279` | Grep `inject|provides` |
| 通道安全契约（resolveSender 签名） | `packages/plugin-sdk/src/plugin-sdk/channel-contract.ts:83-94`；全仓无 `resolveSender(` 调用（仅定义/实现/测试桩） | Grep `resolveSender` |
| 插件系统装配（PluginHost） | `app/src/plugins/index.ts:33-98` | Read 该段 |
| 插件工具注册/注销 | `packages/plugins/src/plugins/core/SdkPluginAdapter.ts:221-256` | Read 该段 |
| 第一方插件硬编码 8 个 | `app/src/plugins/bundled/BundledPluginManager.ts:52-117`（8 个 `builtin: true`，字段 `name`） | Grep `builtin: true` 计数 |
| office 包与 app 侧实现规模 | `app/src/modules/doc/DocModule.ts`（800 行）、`app/src/modules/doc/api/officeHandlers.ts`（1628 行；导出 `handleXxx` 33 个） | `(Get-Content).Count`；`^export\s+(async\s+)?function\s+handle\w+` |
| EmailChannel 默认信任 open + isApproved:true + to/from bug | `packages/channels/src/channels/email/EmailChannel.ts:678-687`（`:680` dmPolicy、`:682-686` resolveSender） | Read 该段 |
| EmailChannel 无入站实现（1104 行） | 全文件搜 `imap/IMAP/receive/inbound` → 0 命中；`EMAIL_CAPABILITIES.threading=false`（`:648`）；`packages/channels/package.json` 无 `imapflow`/`nodemailer` | Grep + 读 package.json |
| 通道默认 dmPolicy 兜底 `'open'` | `packages/channels/src/channels/setupChannels.ts:636`；`packages/channels/src` 下 `dmPolicy: 'open'` 15 个文件 | Grep `dmPolicy: 'open'` |
| 依赖扫描/校验/迁移现有工具 | `app/src/tools/DependencyGraphScanner.ts`、`DependencyValidator.ts`、`ModuleMigrationTool.ts`（仅确认存在，实施前先读） | Glob |
| 门禁脚本与基线文件 | `app/package.json:118,120,129,134,135,137,138,152,156,240`；基线 `.trae/architecture/{startup-graph-baseline,critical-modules-baseline,state-literal-baseline}.json`、`.trae/architecture/kernel-surface-allowlist.json` | 读 `app/package.json` 的 scripts 与各 lint 脚本头注 |
| 既有方向方案 / v1 草稿（本地，不入库） | `dev_docs/基座加固与一切皆插件方案-20261214.md`、`dev_docs/基座加固改造方案-20261214.md` | — |
