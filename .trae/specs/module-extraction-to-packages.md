// MIT License
// Copyright (c) 2026 190615273@qq.com

# 模块拆包方案：办公 / 图像视频 / 渠道 / 技能 / MCP / 插件

- **状态**：✅ **已执行（2026-12-08）** —— P1–P4 全部落地并分四个提交入库；`bun run ci` 全绿（15686 pass / 0 fail）；`contract:golden` 未退化；提交顺序：`4b201c1a4`（media/skills）→ `b4792829c`（office）→ `2889f0303`（plugins）→ 末次提交（mcp）
- **日期**：2026-12-08
- **目标**：把六类模块从 `app/src` 剥离为 `packages/*` 独立包，同时保持既有分层、门禁与运行行为不变。
- **事实源**：`scripts/modules-to-layers.json`（分层）· `scripts/lib/sourceRoots.ts`（扫描根）· `lint:arch` / `lint:infra` / `lint:package-independence`（门禁）
- **实施记录**：见 §10；§8 的决策已按推荐项裁定

---

## 1. 现状盘点（实测，2026-12-08）

| 模块 | 已在 packages | 仍在 app/src | 体量 | 是否需新包 |
|---|---|---|---|---|
| 渠道 | ✅ `packages/channels`（service 层） | 仅消费方（bootstrap / repl / handlers） | 290 文件 / 42.6k 行 | 否（已独立） |
| 技能 | ✅ `packages/skills`（app 层）+ `tool-agent` 技能工具 | `SkillRunTool` 工具实现、命令/CLI 入口 | 54 文件 / 11.1k 行 | 否（补迁 1 个工具） |
| MCP | ✅ `packages/service/src/services/mcp`（service 层，50 文件 / 10.3k 行）+ `tool-mcp`（工具面） | 仅装配（spiWiring / ModuleDefinitions / gracefulShutdown / CLI） | 50 文件 / 10.3k 行 | **是**（`packages/mcp`，从 service 拆出） |
| 办公 | ✅ `packages/tool-office`（工具层，31 / 5.7k） | `modules/doc`（28 / 6.1k）、`modules/mail`（4 / 0.3k）、`modules/calendar`（8 / 1.5k） | 40 文件 / 7.9k 行 | **是**（`packages/office`，业务层） |
| 图像/视频 | ✅ `packages/tool-media`（image/video/voice 等，55 / 14.5k） | `tools/media/MediaModule.ts`（109 行）、`ai/media-generation`（3 / 177 行） | 4 文件 / 0.3k 行 | **否**（并入 tool-media，见 §3.2） |
| 插件 | ✅ `packages/plugin-sdk`（契约，9 / 1.8k） | `app/src/plugins`（73 / 16.6k） | 73 文件 / 16.6k 行 | **是**（`packages/plugins`，运行时） |

### 1.1 渠道（已独立，仅关账）

- `packages/channels` 中**非自引用**的 `@modules/*` 导入实测为 **0 处**（排除 `@modules/channels/*`）；
- `channels-plugin-extraction-precondition.md` 记的 3 处 type-only 引用已不在（该 spec 需订正状态）；
- app 侧仅有消费者：`bootstrap/gracefulShutdown.ts`、`entrypoints/repl.ts`、`infrastructure/http/handlers/channel-handlers.ts` 等 —— 属装配/入口，**留 app**。

### 1.2 技能（已独立，补迁 1 个工具）

- `packages/skills` 承载注册表/加载器/第三方适配/注入/可执行包；
- 仍在 app 的工具实现：`app/src/tools/SkillRunTool/`（只依赖 `@modules/skills`、`@openliri/tool-code`、infra，可平移到 `packages/tool-agent`）；
- `app/src/commands/builtin/skill`、`app/src/cli` 属命令/入口面，**留 app**。

### 1.3 MCP（需拆出独立包）

- 标准层 `packages/service/src/services/mcp/**`（50 文件）无真实 app 导入（仅 2 条注释提及）；
- 全仓 `@openliri/service/services/mcp` 导入点 **253 处**（app + packages）；
- `packages/tool-mcp` 仅 4 个工具实现，注册留 app。

### 1.4 办公（工具已拆，业务模块未拆）

`app/src/modules/doc` 关键依赖（均为 app 层）：

| 文件 | 依赖 | 形态 |
|---|---|---|
| `orchestration/DocOrchestratorProvider.ts:47` | `@modules/workflow` | 运行期 |
| `workflow/DocWorkflowProvider.ts:48` | `@modules/workflow` | 运行期 |
| `DocModule.ts:9,45` | `@modules/tools`（`globalToolManager`）、`@modules/workflow` | 运行期 |
| `pipeline/DocPipelineTool.ts:24-27,34` | `@modules/tools`、`@modules/tools/types/*`、`@modules/runtime/api/CoreAPIImpl`、`@modules/workflow` | 运行期 |

`modules/calendar`：`@modules/tasks`（`CronJobStore` / `computeNextCronRunMs`，3 处）、`@modules/tools`（`CalendarModule.ts:8`）。
`modules/mail`：`@modules/tools`（`MailModule.ts:8`）。

### 1.5 图像/视频（工具已拆，仅剩注册器与 177 行辅助）

- `app/src/tools/media/MediaModule.ts`（109 行）= 工具注册器（引用 `@openliri/tool-media` 的 16 个工具 + `globalToolManager`）；
- `app/src/ai/media-generation`（3 文件 / 177 行）= 媒体能力归一化辅助，仅依赖 infra。

### 1.6 插件（运行时整体仍在 app）

`app/src/plugins` 73 文件 / 16.6k 行；对 app 的依赖仅 7 文件 / 9 处：

| 文件 | 依赖 | 建议落点 |
|---|---|---|
| `core/PluginLifecycleManager.ts:19` | `EffectScope`（`@modules/context`） | 改用 `@openliri/infra/utils/EffectScope`（已存在） |
| `host/PluginHostSupervisor.ts:29`、`utils/toolRegistration.ts:12-14` | `Tool` / `buildTool` / `createToolResult` | 改用 `@openliri/infra/utils/toolContract/*` |
| `types/PluginTypes.ts:5` | `PluginManifest`（`@modules/types/plugin`） | 改用 `@openliri/plugin-sdk`（已定义 `PluginManifest`，需 R02 去重） |
| `core/PythonPluginAdapter.ts:26` | `@modules/ai` | 注入 `AIProviderPort`（见 §4） |
| `bundled/CanvasToolPlugin.ts:9`、`bundled/MediaPlugin.ts:14` | `@modules/tools` 具体工具 | **bundled/ 留 app**（第一方组装） |

---

## 2. 目标包布局

| 新包 | 层 | 来源 | 保留在 app 的部分（装配/入口） |
|---|---|---|---|
| `packages/office` | app | `modules/doc` + `modules/mail` + `modules/calendar` 的纯业务部分 | `DocModule` / `MailModule` / `CalendarModule` 生命周期、`*Provider` 适配、HTTP/Channel handler、`DocPipelineTool` 注册 |
| `packages/plugins` | app | `app/src/plugins` 的运行时（core/loader/registry/host/install/marketplace/provider/distribution/hotload/api/categories/channel/contracts/types/utils） | `bundled/` 第一方插件、启动装配 |
| `packages/mcp` | service | `packages/service/src/services/mcp/**` | app 侧装配（spiWiring / ModuleDefinitions / gracefulShutdown / CLI） |
| —— | —— | `tool-office` / `tool-media` / `channels` / `skills` 保持 | —— |

依赖方向（单向）：`office → tool-office`、`plugins → plugin-sdk`、`mcp → tool-mcp`；业务包**不得**反向依赖工具包。

---

## 3. 依赖处置（拆包能否成立的关键）

### 3.1 复用已有下沉落点（零新抽象）

- `@modules/tools/types/*` → `@openliri/infra/utils/toolContract/*`（`Tool` / `ToolResult` / `ToolUseContext` 等已存在）；
- `@modules/context` 的 `EffectScope` → `@openliri/infra/utils/EffectScope`；
- `PluginManifest` → `@openliri/plugin-sdk`（当前 `app/src/types/plugin.ts` 与 SDK 各有一份，须按 R02 合并为一份）。

### 3.2 注入端口（禁止包内触碰 app 单例）

| app 依赖 | 端口（包内定义接口） | 装配方（app） |
|---|---|---|
| `globalToolManager` / `getToolRegistry` | `ToolRegistrationPort { register(tool): void }` | `entrypoints/init.ts` |
| `getWorkflowEngine` / `createRunRecordCollector` | `WorkflowEnginePort` | `DocModule` / app workflow |
| `getCoreAPI`（`DocPipelineTool`） | `CoreAPIPort`（窄接口） | `entrypoints` 注入 |
| `CronJobStore` / `computeNextCronRunMs` | `SchedulerPort`（或把该工具下沉 `packages/service`） | `CalendarModule` |
| `@modules/ai`（plugins） | `AIProviderPort`（provider 能力 + 路由） | 插件宿主装配 |

> 原则：**包内不 import `@modules/*`（app/src）**，否则 `lint:package-independence` 会新增违规（基线只减不增）。

### 3.3 图像/视频：不新建重复包

- `tool-media` 已经是图像/视频的独立包；本项只做两件事：
  1. `ai/media-generation` 的 3 个文件并入 `packages/tool-media`（`media-generation/` 子目录）；
  2. `MediaModule.ts` 改为 app 侧注册适配器（注入 `ToolRegistrationPort`），不再包含业务逻辑。
- 若后续出现"业务层媒体编排"，再单独立 `packages/media`，避免现在建空包。

---

## 4. 分阶段实施

### P0 前置（1 个提交）

1. `PluginManifest` 去重（plugin-sdk 为唯一事实源）；
2. 确认 `toolContract` 已导出 `buildTool` / `createToolResult`，否则补齐；
3. 为 `SchedulerPort` / `WorkflowEnginePort` / `CoreAPIPort` / `ToolRegistrationPort` / `AIProviderPort` 建立端口类型（放各包或 `packages/tool-base`）；
4. 订正 `channels-plugin-extraction-precondition.md`：状态改为"渠道已完成独立，剩余引用为 0"。

**验收**：`typecheck` 绿；`lint:package-independence` 无新增。

### P1 低风险迁移（各 1 提交）

1. `ai/media-generation` → `packages/tool-media/src/tool-media/media-generation/`，app 侧改薄 re-export（或全量改 import）；
2. `app/src/tools/SkillRunTool` → `packages/tool-agent`（工厂 `builtinToolRegistry` 留 app，仅改 import）；
3. `MediaModule` 改为注入 `ToolRegistrationPort`。

**验收**：`bun test app/tests/tools` / `app/tests/skills`；`lint:infra` 0 新增；工具数不变（STATUS/SUPPORT-LEVELS 对拍）。

### P2 `packages/office`（业务层）

顺序（先纯后耦合）：

1. **纯实现**：`types/*`、`detection/*`、`template/*`、`placeholder/*`、`document/*`、`workflow/PptRefiner`、`audit/*`、`observability/*`、`concurrency/*`、`installation/*`；
2. **端口改造**：`DocOrchestratorProvider` / `DocWorkflowProvider` / `DocPipelineTool` 改用 `WorkflowEnginePort` / `CoreAPIPort`；
3. **mail / calendar**：`MailSendTool`、`CalendarMerger`、`AIScheduleIndex`、`ScheduleHook` 迁入；`CronJobStore` 走 `SchedulerPort`；
4. **app 保留**：三个 `*Module` 生命周期、`officeHandlers`、`DocChannelHandler`、`officeSentRecorder`、`DocPipelineTool` 的注册动作。

**验收**：`lint:package-independence`（office 包零 app import）；`bun test app/tests/modules`；doc/mail/calendar 三模块启动、MCP 工具注册、日历调度回归。

### P3 `packages/plugins`（运行时）

1. 迁移 `core/` `api/` `install/` `marketplace/` `provider/` `distribution/` `hotload/` `host/` `management/` `managers/` `lifecycle/` `categories/` `channel/` `contracts/` `types/` `utils/`；
2. 按 §3.1 / §3.2 改依赖（EffectScope / toolContract / PluginManifest / AIProviderPort）；
3. `bundled/` 留 app（仅改 import 到 `@openliri/plugins` 与新 SDK）。

**验收**：`bun test app/tests/plugins`（19 文件）；插件加载/禁用/热载/宿主进程/签名闸回归。

### P4 `packages/mcp`（service → 独立包）

1. 移动 `packages/service/src/services/mcp/**` → `packages/mcp/src/mcp/**`；
2. 全仓改写 `@openliri/service/services/mcp` → `@openliri/mcp`（253 处，脚本化 codemod + `typecheck` 校验）；
3. `app/tsconfig.json` 增加 `@openliri/mcp` 与 `@openliri/mcp/*`；
4. `packages/service` 不再导出 mcp；更新 `modules-to-layers.json`（`mcp` 仍 service 层）。

**验收**：`typecheck`；`bun test app/tests/mcp`（11 文件）；MCP `tools/list` 真机 63 工具不回归；`lint:arch` / `lint:infra` 绿。

---

## 5. 门禁与接线清单（每个新包都要过）

| 接线点 | 文件 | 动作 |
|---|---|---|
| 工作区 | 根 `package.json` | `workspaces: ["packages/*"]` 已自动覆盖 |
| 别名 | `app/tsconfig.json` | 新增 `@openliri/<pkg>` 与 `@openliri/<pkg>/*` |
| 分层 | `scripts/modules-to-layers.json` | 登记新模块与层（office/plugins=app，mcp=service） |
| 扫描根 | `scripts/lib/sourceRoots.ts` | 自动发现，无需改 |
| 包独立 | `scripts/lint-package-independence.ts` | **不得新增** `@modules/*`-to-app；必要时先做 §3 端口 |
| 物理边界 | `app/scripts/lint-infra-boundary.ts` | 为新包补扫描根常量 + 规则（R42+）；建议同批改为表驱动 |
| 包 lint | `app/package.json#lint:packages` | 包清单加入新目录 |
| 台账 | `app/docs/SUPPORT-LEVELS.md` / `STATUS.md` | 测试路径变化后 `gen:support-levels` / `gen:status` |
| 测试 | `app/tests/**` | 测试**不迁**，只改 import；证据路径同步台账 |

---

## 6. 整体验收标准

1. `app/src` 下目标目录只剩"装配/入口适配"（§2 表最后一列）；
2. 每个新包 `lint:package-independence` 零新增（基线不涨）；
3. `bun run ci` 全绿；`bun run contract:golden` 无退化；
4. 工具/通道/技能数量与注册面不变（`STATUS.md`、`SUPPORT-LEVELS.md` 对拍）；
5. 每个阶段独立提交，可单独 `git revert` 回滚。

---

## 7. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 包内继续 import `@modules/*` 导致独立门禁红 | P0 先建端口/复用下沉落点；每阶段先跑 `lint:package-independence` |
| 全局单例被包内触碰 | 包内只定义端口，单例装配留 app（沿用 `tool-office`/`tool-media` 先例） |
| 循环依赖（office ↔ workflow/tools） | 单向依赖：业务包 → 工具包；app 负责装配 |
| MCP 253 处 import 改写遗漏 | codemod + `typecheck` + `rg '@openliri/service/services/mcp'` 归零校验 |
| 插件宿主/签名/热载行为回归 | 每阶段跑 `app/tests/plugins`；宿主进程与签名闸单测先行 |
| 测试与台账漂移 | 测试不迁，只改 import；提交前 `gen:support-levels --check` |

---

## 8. 决策（已裁定，2026-12-08）

1. **office 包粒度**：✅ **单包** `packages/office`（`doc/` `mail/` `calendar/` 子路径，含原 `app/packages/office` 的 email/calendar 实现）。
2. **media 包**：✅ **复用** `packages/tool-media`（`ai/media-generation` 并入其 `media-generation/`，不新建 `packages/media`）。
3. **MCP**：✅ **新建** `packages/mcp`（标准层迁出；`@openliri/service/services/mcp` → `@openliri/mcp` 全量改写；增强层 `MCPTool`/CLI 仍留 `packages/service/src/mcp`）。
4. **plugins**：✅ **新包只放运行时**，`bundled/`、`PluginSystem`（`app/src/plugins/index.ts`）与 Python 适配器留 app。
5. **临时基线**：✅ **不允许**；未新增 `package-independence` 基线，app 依赖一律用端口消除。

---

## 9. 不在本方案范围

- 不改变任何模块的**业务行为**、注册时序与工具可见性；
- 不把 `entry`/`ui` 相关代码（CLI、命令、HTTP handler、React 客户端）迁入 packages；
- 不重构 `app/src/ai` 的模型供应商体系（仅通过 `AIProviderPort` 暴露给插件包）。

---

## 10. 实施记录（2026-12-08）

### 10.1 新包与迁移范围

| 包 | 层 | 迁入 | app 保留 |
|---|---|---|---|
| [packages/office](file:///e:/PY/Documents/CODES/PY_APP/packages/office/package.json) | app | `modules/doc` 纯实现、`modules/mail`（types/tools/channel）、`modules/calendar`（types/EventBus/AIScheduleIndex/Merger/ScheduleHook/tools）、原 `app/packages/office` 的 email/calendar | 三个 `*Module` 生命周期、`api/officeHandlers`、`DocModule`、Python 无关 |
| [packages/plugins](file:///e:/PY/Documents/CODES/PY_APP/packages/plugins/package.json) | app | `plugins/` 运行时（core/api/install/marketplace/provider/distribution/hotload/host/management/managers/lifecycle/categories/channel/contracts/types/utils） | `PluginSystem`（`plugins/index.ts`）、`bundled/`、`core/PythonPluginAdapter`、`pythonPluginConfigMigration` |
| [packages/mcp](file:///e:/PY/Documents/CODES/PY_APP/packages/mcp/package.json) | service | `packages/service/src/services/mcp/**`（标准层 50 文件） | 增强层 `packages/service/src/mcp`（`MCPTool`/CLI）、app 侧装配 |
| `packages/tool-media` | app | `ai/media-generation/*`（3 文件） | `tools/media/MediaModule.ts` 注册适配 |
| `packages/tool-agent` | app | `tools/SkillRunTool/*`（2 文件） | `builtinToolRegistry` 注册 |

### 10.2 新增端口

- office：[ports.ts](file:///e:/PY/Documents/CODES/PY_APP/packages/office/src/office/ports.ts) —— `CronJobStorePort` / `WorkflowProviderPort` / `DocPipelinePorts`
- plugins：[pluginToolRuntimePort.ts](file:///e:/PY/Documents/CODES/PY_APP/packages/plugins/src/plugins/host/pluginToolRuntimePort.ts) —— 工具注册表 / 运行时元数据 / 类别校验；由 `entrypoints/init.ts` 注入
- plugins：`PythonPluginConfig` 类型下沉至包内 `types/PythonPluginConfig.ts`，适配器实现仍留 app

### 10.3 门禁与台账

- 新增物理边界：**R42**（office）、**R43**（plugins）、**R44**（mcp）；别名解析改为「包名已登记则按包名，否则回退子路径首段」
- 同步：`modules-to-layers.json`、`lint:packages`、eslint 三份包配置、状态机目录与豁免、不变量注册表、证据台账（含 `archive/evidence-detail.jsonl` 重生成）、执行入口台账、工具名棘轮
- **未新增 `package-independence` 基线**

### 10.4 验收读数

- `bun run typecheck`：通过
- `bun run ci`：**15686 pass / 42 skip / 0 fail**（全量测试 + 全部静态门禁）
- `@openliri/service/services/mcp` 残留：**0**
