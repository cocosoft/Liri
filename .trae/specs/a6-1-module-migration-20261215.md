# A6-1 模块迁移（SDK 类别试点 + Office 归位）— 拆批评审方案

> **状态**：✅ **A6-1-0 / A6-1-1 已实施（2026-12-15，media 试点）**；✅ **A6-1-2 Office 归位（a/b/c/d）已实施（2026-12-15，见 `a6-1-2-office-migration-20261215.md`）**。
> **前置**：ADR-001（方案 1）；A4-0/A4-1/A4-2/A4-3（批次 1–5）/A4-4（0–3）已实施（统一生命周期描述符 + 定义层调度声明）；A6-0 已实施（office 复合能力分类契约）。
> **上游方案**：`base-hardening-and-pluginization-20261214.md` §3 A6；`a0-base-hardening-audit-20261214.md` §1.2（四栏表）。
> **门禁约束**：CD01–CD07（删除走六步核查、关键模块不以静态零引用为删除依据）；CS01（单一真源）；每迁一个模块需单测 + 启停开关实测 + CI 全绿。

---

## 1. 范围与结论先行

**A6-1 要解决什么**：按 A6 顺序开始把「可抽 / 需拆」的模块向插件形态迁移。A6 顺序为：① SDK 已有类别模块（image_generation / speech / cli_backend / provider / skill）；② office（A6-0 已补复合契约，先拆 `DocModule` 与 `officeHandlers`）；③ 强耦合面（tools/session）；security/permission/sandbox 永不移出基座。

**结论（建议）**：

1. **两步走（D1=A）**：先做「**业务实现包化 + 能力分类声明 + app 薄适配**」（可独立验收、不依赖 PluginHost 内置模块适配器），再做「PluginHost 宿主接管」（作为独立 A6-4/ADR，依赖 A4-4 之后的适配器评审）。
2. 第一批先做 **A6-1-0 能力映射声明**（无行为变化）+ **A6-1-1 SDK 已有类别试点**（候选 `media` / `skills` / `voice`，推荐 `media`：它已同时存在模块定义与 bundled `MediaPlugin` 两条轨，正好收敛双轨；若评审求最保守可改 `skills`）。
3. Office 作为 **A6-1-2** 独立批次：先拆 `DocModule`（app 侧 800 行 MCP 直连/降级/健康检查）与 `officeHandlers`（1628 行 / 33 个 `handleXxx`）归位到 `packages/office`（端口注入，不反向依赖 app 模块）。
4. 本轮只做 A6-1-0 + A6-1-1；A6-1-2 需单独评审（体量大、跨包端口设计）。

---

## 2. 现状核对（证据，2026-12-15）

### 2.1 前置就绪度

| 前置 | 状态 | 证据 |
|---|---|---|
| 模块统一调度（描述符驱动） | ✅ A4-3 批次 1–5 + A4-4 完成 | 70/70 模块 `schedule` 在 `ModuleDefinition.schedule`；`ModuleInitializer` 4 接入点走 `unifiedLifecycleSchedule.ts`；kernel 旧策略表已删除 |
| 启停能力（A1） | ✅ | `ModuleEnablement` + `startup.yaml modules.enabled/disabled`，不可禁用集含 security/permission/sandbox 等 |
| 服务契约（A2a/A2b） | ✅ | `KernelServiceRegistry` 命名空间/owner/unregister；SDK `provides/inject` |
| 事件链（A3） | ✅ | `EventBus.waterfall`；system-prompt 片段注入已接 |
| Office 复合能力契约（A6-0） | ✅ | SDK `PLUGIN_CATEGORIES.office`（`composite: true`，`IOfficePlugin`）；宿主 `PluginCapability` 同步 |
| PluginHost 内置模块适配器 | ✅ A6-4-1 已建（A6-4-4 batch1–8 切换 60 模块） | `BuiltinModulePluginAdapter` + `builtinModulePlugins` 投影（`app/src/modules/builtinModulePlugins.ts`）；batch1–8 经 `BuiltinModuleLifecyclePort` 交由 `PluginHost` 执行生命周期 |

### 2.2 A6 候选模块（来自 A0-1 四栏表 + 本次复核）

| 模块 id | 初判 | SDK 已有类别 | 物理落点 | 现状要点 | 首批建议 |
|---|---|---|---|---|---|
| `media` | 可抽 | `image_generation`（含图片/视频/音频工具，属混合能力） | `app/src/tools/media/MediaModule.ts`（约 4KB，实例 onReady 由 `main.ts` 显式调用）+ `packages/tool-media`（Image/Video/Voice 工具集） | **双轨**：`BundledPluginManager` 8 硬编码条目含 `media`（`app/src/plugins/bundled/MediaPlugin.ts`），同时模块定义 `media` 也存在 | 推荐试点（收敛双轨） |
| `skills` | 可抽 | `skill` | `packages/skills`（约 380KB） | 无 app 侧同名目录；模块定义仅元数据 + 依赖 core | 保守备选（边界干净） |
| `voice` | 可抽 | `speech` | `packages/service/src/voice`（约 168KB） | 无 app 侧同名目录；模块 ON_DEMAND | 备选 |
| `doc` | **需拆** | `office`（复合） | `app/src/modules/doc/DocModule.ts`（28.9KB）+ `app/src/modules/doc/api/officeHandlers.ts`（49.9KB，33 个 `handleXxx`）+ `packages/office` + `packages/tool-office` | `DocModule` 混合 MCP 直连/降级/健康检查/编排工具注册；`officeHandlers` 依赖 app 侧 `@modules/tasks`（`CronJobStore`）、`@modules/infrastructure`、`@modules/runtime/api/CoreAPIImpl` 等 | A6-1-2 单独批次 |
| `mail` | 可抽 | `office` | `app/src/modules/mail/MailModule.ts`（3.4KB）+ `packages/office` | 已有 A4-0 声明式 `onReady/onDestroy`；边界清楚 | 随 office 批次 |
| `calendar` | 可抽 | `office` | `app/src/modules/calendar/CalendarModule.ts`（4.5KB）+ `packages/office` | 同上；依赖 chronos | 随 office 批次 |
| 其余可抽 | — | 部分无对应 SDK 类别 | buddy/docs/lsp/remote/knowledge/acp/delivery/auto-reply/diagnostics/insights | 见 A0 四栏表 | A6-2 后续批次 |

**A6-0 契约边界（如实）**：`packages/plugin-sdk/src/plugin-sdk/categories.ts` 目前只定义了分类元数据与 `Provider/Tool/Hook/Channel/Skill` 接口；`office` 仅登记元数据（`requiredInterfaces: ['IOfficePlugin']`），宿主侧 `packages/plugins/.../PluginCategories.ts` 已定义 `IOfficePlugin` 接口；SDK 侧 `IImageGenerationPlugin` / `ISpeechPlugin` 等仅有接口名、尚无对应 TS 接口定义（需要时在 A6-1-1 补齐，作为契约增量）。

### 2.3 双轨与耦合证据

- `app/src/plugins/bundled/BundledPluginManager.ts` 的 8 个硬编码内置插件条目（`buddy/canvas/monitoring/help/settings/status/welcome/media`）与 `MODULE_DEFINITIONS` 的 70 个模块是两套清单（A4 验收点「8 硬编码条目与模块映射清晰」尚未完成）。
- `app/src/modules/doc/api/officeHandlers.ts` 顶层 import 包含 app 层模块（`@modules/infrastructure`、`@modules/tasks`、`getCoreAPI`），属于「业务逻辑留在 app 适配面」的耦合，A6 的「可禁用后剩余仍能起来」判据要求先端口化。

---

## 3. 待评审决策点（含推荐）

| # | 决策 | 推荐 | 备选与理由 |
|---|---|---|---|
| **D1** | 迁移形态：先包化还是直接交给 PluginHost？ | **A 两步走**：① 业务包化 + 能力声明 + app 薄适配（本阶段可独立验收）；② PluginHost 内置模块适配器（另立 ADR/A6-4，依赖 A4-4 终态） | **B 直接做宿主接管**：需跨 `packages/plugins` 建立 `ModuleDefinition → SDK Plugin` 适配（生命周期/DI/启停/状态映射），风险与改动量远大于 A6-1；建议后置 |
| **D2** | 能力声明载体 | 给 `ModuleDefinition` 增可选 `pluginCapability?: PluginCategoryCapability`（类型复用 `@modules/plugin-sdk`，并复用 `validateCategory()` 校验；office 复合：doc/mail/calendar 均标 `'office'`） | 独立映射表文件（仍是第二份清单，CS01 不优先）；直接用 `ModuleCategory` 枚举（语义不等价：`OTHER` 39 个模块无法区分） |
| **D3** | 首批 SDK 类别试点模块 | **`media`**（已存在 bundled `MediaPlugin` 与模块 `media` 双轨，A6-1 正好收敛；但需先确认 `packages/tool-media` 内图片/视频/音频混合能力如何映射 `image_generation`/`speech`，必要时采用复合能力声明） | **`skills`**（边界最干净、无 app 侧同名目录，适合作为最小试点）；**`voice`**（speech 类别，但依赖 tools 且包在 service 下） |
| **D4** | Office 拆分顺序 | `doc` 先行（先拆 `officeHandlers` 33 个 handler 到 `packages/office` 端口化、再薄化 `DocModule` 的 MCP 直连/降级/健康检查）；`mail/calendar` 随其后 | 先迁 `mail/calendar`（体量小、边界清，但价值低于 `doc` 的「需拆」问题） |

---

## 4. 推荐推进步骤（D1=A / D2=定义层字段 / D4=doc 先行）

### 4.1 A6-1-0 能力分类映射声明（无行为变化，独立提交）

- `app/src/modules/moduleTypes.ts`：`ModuleDefinition` 增可选 `pluginCapability?: PluginCategoryCapability`（类型复用 SDK，不新造枚举）；
- `ModuleDefinitions.ts`：为已确认类别的模块声明能力（office: `doc/mail/calendar` → `'office'`；media → `'image_generation'`（混合能力若评审选复合则另议）；skills → `'skill'`；voice → `'speech'`）；
- 测试：新增 `moduleCapabilityContract.test.ts` 断言每个声明值通过 `validateCategory()`；冒烟/单测确认不改变启动与启停行为；
- 验收：模块测试 + `bun run ci`。

### 4.2 A6-1-1 SDK 类别试点迁移（按 D3 拍板，独立提交）

- 若选 `media`：
  1. 盘点 `BundledPluginManager` 中 `media` 条目与 `MediaPlugin` 的消费者；确认「模块 `media`」与「bundled 插件 `media`」谁被实际调度（避免同批删除双轨，严格走 CD05：先停用一条轨→观察→再删）；
  2. 将 app 侧 `MediaModule` 实例逻辑薄化/归位到 `packages/tool-media`（或插件描述符），在定义层声明能力；
  3. 单测 + 启停开关实测（`modules.disabled: ['media']` 启动不报错、其余就绪）+ CI/golden；
- 若选 `skills`：补齐 SDK `ISkillPlugin` 与模块 `skills` 的契约映射与端口测试，验证禁用后基座仍可启动；
- 诚实边界：本条不宣称完成了 PluginHost 宿主接管（D1=A 第二步另立）。

### 4.3 A6-1-2 Office 归位（具体评审方案见 `a6-1-2-office-migration-20261215.md`）

1. `officeHandlers.ts`（33 个 `handleXxx`，覆盖 doc/mail/calendar 三域）按域拆到 `packages/office`，经端口注入替代 app 层 import（`CronJobStore`、`@modules/infrastructure`、`getCoreAPI`）；
2. `DocModule`（约 800 行）拆出 MCP 直连/降级/健康检查/编排工具注册，app 侧保留薄生命周期装配（对齐 A4 描述符 `onReady/onDestroy`）；
3. `mail/calendar` 随同对齐 office 复合能力声明与启停实测；
4. 每步独立提交 + CD01–CD06（若涉及删除旧 handler/旧入口）。

### 4.4 A6-2 / A6-4（后续，不在本轮）

- **A6-2**：其余可抽模块（buddy/docs/lsp/remote/knowledge/acp/delivery/auto-reply/diagnostics/insights）逐批迁移；评审方案见 `a6-2-module-migration-20261215.md`（首批 `auto-reply` 包化 + 已包化三域边界收尾）；
- **A6-4**：PluginHost 内置模块适配器与 8 个 bundled 硬编码条目收敛（ADR-001 方案 1 终态）。

---

## 5. 每批验收与回滚

- **验收**：每迁一个模块：对应单测 + 启停开关实测（禁用后剩余基座可启动、依赖缺失有显式报错）+ `bun run ci` + `bun run contract:golden` 不退化；
- **删除安全**：若涉及删除旧入口/旧文件，严格按 CD01–CD07：先摘入口 → 观察 → 再删实现，独立提交并保留回滚点；security/permission/sandbox 永不移出基座；
- **回滚**：每批独立提交；能力声明字段为可选，回退提交即回到 A6-0 状态。

---

## 6. 非目标与诚实边界

- 本阶段不做「一次性搬 70 模块」；不做 PluginHost 接管（A6-4）；不改安全域/会话核心；
- 不宣称 A6-1 完成后模块即由插件宿主调度；能力声明与包化是可独立验收的中间态；
- `media` 的混合能力（图片/视频/音频）与现有 bundled 重复轨需在实施前先做消费者盘点（CD01–CD03）。

---

## 7. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-15 | 初稿：A6-1 拆批评审方案（前置就绪核对、候选评估、D1–D4 决策点、A6-1-0/1/2 步骤与验收） |
| 2026-12-15 | 实施 A6-1-0：`ModuleDefinition` 增可选 `pluginCapability`（复用 SDK `PluginCategoryCapability`）；声明 6 个模块（doc/mail/calendar → office，media → image_generation，skills → skill，voice → speech）；新增 `moduleCapabilityContract.test.ts`（validateCategory 校验 + 可选字段不影响调度/启停） |
| 2026-12-15 | 实施 A6-1-1（media 试点）：① 盘点结论——bundled `MediaPlugin` 类无任何实例化调用方（仅 `bundled/index.ts` 转出），`BundledPluginManager` 的 `media` 条目仅被 `PluginHost.initialize()` 用作 PluginRegistry fallback 元数据（不加载类）；运行期只有模块轨 `main.ts initializeMediaModule()` → `MediaModule.onReady()`，bundled 轨按 CD05 留待 A6-4 清理；② 新增 `packages/tool-media/src/tool-media/mediaModuleTools.ts` 的 `createMediaModuleTools()`（16 个工具构造清单归位包内），app `MediaModule` 改为循环注册薄适配；③ 新增 `app/tests/tools/mediaModuleTools.test.ts` 断言 16 工具名与 `MEDIA_TOOL_GOVERNANCE` 一一对应；既有 `runtimeToolRiskBridge` 测试 16 项仍全绿 |
