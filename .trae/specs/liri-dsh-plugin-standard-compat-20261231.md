# Liri 兼容 DSH 插件标准改造方案

> **日期**：2026-12-31
> **状态**：📝 方案落盘（第八版：待确认项已确认；**P0/P1/P2 已完成**（含代理 token 收紧、headless Chromium 真实渲染与 UI fixture 渲染验证）；**P3 进行中**（commands 可读枚举/MCP 配置行/systemPrompt/C2 guard 已验证）；进入 P3 收尾与 P5）
> **前置**：`.trae/specs/mcp-split-completion-dsh-compat-20261231.md`（C4/K0/K1）、`.trae/specs/liri-kernel-k2-seam-migration-20261231.md`（K2/K3）
> **参照**：本机 DSH Desktop `0.2.2-rc.5`（`cordis@4.1.0`、`dsh-plugin-manager`/`dsh-mcp-manager`/`dsh-mcp-client@0.2.2-rc.5`）；npm 公开的 `@deepseek-ai/dsh`（MIT，latest `0.4.0-rc.2`，`engines.node: ^24.22.3 || >=26.13.1`，含 `dsh-web-app`、`dsh-plugin-manager`、全部 `dsh-client-ui-*`、SDK/headless profile）；第三方 bundle `@blugart-dev/dsh-superpowers@1.0.1`；`openliri/liri-dsh-plugin@0.1.0`

---

## 一、目标、非目标与约束（含已确认要求）

### 已确认要求

1. **DSH 插件必须“不改代码”就能在 Liri 中加载并运行**：第三方 bundle 原样安装、原样加载，不要求插件作者做 Liri 适配改造。
2. **WebUI 面板类插件尽量支持**：能支持最好；若不能全部原生支持，要给出可落地的可行形态与边界说明（见第八节）。

### 目标

1. Liri 能安装/启用/禁用/卸载/更新 **DSH bundle**（`package.json#dsh.bundle.patch` + `cordis.patch.yml` + profile bundles + locale/icon/detail + 版本门禁）。
2. Liri 能加载 **未修改的 DSH Host 插件**（Cordis 插件：`name`/`inject`/`apply(ctx, config)`/`Config`/Service），并把其贡献的 tools / skills / commands / system-prompt 条目 / MCP 配置等接入 Liri 能力面。
3. DSH 插件产生的工具调用、MCP 启动、文件/Shell 操作仍受 Liri 的权限、审批、沙箱与审计链约束，不能绕过。
4. 与 Liri 现有 `plugin.json` / `plugin-sdk` 插件体系**并存**，不破坏既有插件与市场。
5. WebUI 插件按第八节的两条路径支持：优先“嵌入真实 DSH Web 客户端面”（可让 UI 插件不改代码渲染在 Liri 工作台面板中）；原生融入 Liri 主界面按 slot 子集渐进评估。

### 非目标

- 不把所有 MCP 仓库改造成 DSH 插件包（维持 `mcp-split-completion-dsh-compat-20261231.md` 的结论）。
- 不重写 Liri 现有内核/agent loop/插件体系。
- 不修改 DSH 上游包；不要求第三方 DSH 插件改代码。
- 不承诺“任意 DSH 插件在 Liri 主界面原生渲染”；不支持的边界必须显式诊断。

### 约束（来自仓库规则）

- 新能力放独立包（`packages/dsh-compat`），遵守 `R03` 模块边界、`R9–R28` 物理包边界、`R04-001` 文件行数、`R08` 状态持久化；kernel 保持零 I/O。
- 基础设施复用：日志 `Logger.ts`、错误 `handleError()`、路径 `@openliri/infra/environment`（禁止硬编码家目录路径）、配置 `configManager`。
- 工具治理 `TG01–TG09`：审批-权限关系不变量、三轴分档、声明枚举覆盖；动态注册的 DSH 工具必须走同一工具风险与审批判定，不能因“插件自报只读”直接放行。
- 提示安全：插件只能**贡献**系统提示条目，不得改写 L0 固化段（与 `PluginAbi` 硬约束①一致）。

---

## 二、DSH 插件标准拆解（已核对）

| 层 | 内容 | 关键事实 |
|---|---|---|
| L1 包与组合 | `package.json#dsh.bundle.patch`、`cordis.patch.yml`（`insert` / id 覆盖 / `disable`、`!!js` 表达式）、profile `dsh.profile.bundles`、`locale/*.json`（`meta.title/description/detail`）、`./icon`、`engines.dsh` / DSH peer 版本声明 | 安装/组合由 profile + Loader 决定，不是单文件 manifest |
| L2 Host 插件 | 模块导出 `apply(ctx, config)`（可带 `inject`/`Config`）或 Service 类；用 `ctx.effect`/`ctx.on` 注册可撤销资源；依赖 `ctx.*` 服务面（`tools`、`skills`、`systemPrompt`、`commands`、`logger`、`config`、`mcpManager`、`session`、`llm`、`fs`、`shell` 等） | 真实例：`dsh-superpowers` 使用 `ctx.effect` / `ctx.inject` / `ctx.get` / `ctx.logger` / `ctx.skills` / `ctx.systemPrompt` / `ctx.tools`；`liri-dsh-plugin` 使用 `ctx.mcpManager.register` |
| L3 生命周期管理 | `dsh-plugin-manager`：pnpm 装进 profile、锁、构建脚本审批、启停 bundle/行、HMR、版本兼容/豁免、更新 | DSH 会校验 `engines.dsh` 或 DSH peers，不满足则拒绝安装 |
| L4 Client/UI 插件 | `package.json#dsh.client`（`platform`/`immediately`/`inject`/`external`）+ `./client` 产物；浏览器 `window.__ModuleLoader__.load({id, factory(require){...}})` lazy-CJS 模块表、`require('react')`、`ctx.slots.inject/register`、locale/theme/remote API；`dsh.client.inject` 依赖其它 DSH 客户端插件（如 `@deepseek-ai/dsh-client-ui-conversation`） | 客户端插件深度绑定 DSH 客户端运行时与其 `dsh-client-ui-*` 基座；官方客户端插件约 30+ 个 |

**关键事实**：
- 本机 DSH 有 332 个 `@deepseek-ai/*`/cordis 包；`@deepseek-ai/dsh` 已公开发布到 npm（MIT，0.4.0-rc.2，含 `dsh-web-app` + 全套客户端 UI 包 + `dsh-plugin-manager` + SDK profiles），可直接作为嵌入运行时依赖，而不用逐个重实现服务。
- DSH Host 插件是**在宿主进程内执行任意 JS 代码**，没有 Liri 第三档插件的子进程隔离。
- DSH 客户端插件不直接 import DSH 包（通过 `window.__ModuleLoader__` + `require('react')` + client ctx 服务），但 `dsh.client.inject` 会依赖 DSH 自己的客户端基座插件与 slot 契约 ⇒ 只有 DSH 客户端运行时本身能原样承载它们。

---

## 三、兼容性分级

| 级别 | 定义 | 典型例子 | 支持形态 |
|---|---|---|---|
| **C0 配置/组合型** | bundle 只插入配置型行（如 `dsh-mcp-client`、`openliri-mcp`） | `liri-dsh-plugin` 的 `openliri-mcp` bundle、纯 `mcp-client` bundle | 嵌入 DSH 运行时原生加载 |
| **C1 能力贡献型 Host 插件** | Cordis 插件，贡献工具/技能/命令/提示条目/配置 | `dsh-superpowers` skills 插件、工具提供类插件 | 嵌入 DSH 运行时原生运行 + 桥接进 Liri 能力面 |
| **C2 行为接管型 Host 插件** | 拦截工具策略、监听会话/agent 事件、自定义 Service/事件 | superpowers 的 `gate` | 在 DSH 运行时内原生运行、行为完整；对 Liri 自身 agent loop 的跨进程影响见第九节边界 |
| **C3 Client/UI 插件** | `dsh.client` + slots + React + remote | 装饰、面板、设置页类插件 | U1：嵌入 DSH Web 客户端面（不改代码渲染）；U2：原生 Liri 界面仅支持 slot 子集（见第八节） |

---

## 四、路线对比与推荐（第二版结论）

### 候选路线

| 路线 | 做法 | 优点 | 主要代价/风险 |
|---|---|---|---|
| **B. 嵌入真实 DSH 运行时（推荐主路线）** | Liri 以子进程方式运行真实的 `@deepseek-ai/dsh`（独立 profile、原样 `dsh-plugin-manager`/Loader/Cordis/Web 客户端），把其 Host 插件贡献桥接进 Liri 能力面；WebUI 插件由嵌入的 DSH Web 客户端面渲染 | **对“不改代码加载运行”保真度最高**：manifest/patch/版本门禁/服务面/HMR/启停全部官方实现，随版本演进；Host + Client 插件都能原样跑；MIT 许可、npm 可依赖；不要求 Liri 运行时（Bun）兼容 DSH 的 Node 依赖 | 多一个 DSH 运行时进程/依赖体积（~332 包 / 11MB+ 解包）；需要 Node 运行时（`^24.22.3 \|\| >=26.13.1`）；跨进程桥接有语义边界（C2 钩子作用于 DSH 自己的 agent loop，而非 Liri 的 loop）；UI 插件渲染在 DSH 自己的界面里，不在 Liri 原生聊天 chrome 中 |
| **A. 进程内 Cordis 兼容宿主** | Liri 依赖官方 `@deepseek-ai/cordis`，自己在 app 层重实现 DSH 服务面与 bundle/profile 管理 | 单进程；插件可直接作用于 Liri 自己的 agent loop / 工具链 / 提示 | “不改代码运行”要重实现整个 DSH 服务面与事件契约（数百包的服务语义是移动靶），保真度低、维护成本极高；Liri 的 Bun 运行时与 DSH Node 依赖兼容性风险；C3 UI 仍需重建客户端运行时 |
| **C. 插件包转换/重打包** | 把 DSH bundle 转成 Liri `plugin.json`/SDK 形态 | 表面快 | 违反“不改代码/生态兼容”的目标，只能覆盖极简插件；不推荐 |

### 推荐

**以 B 为唯一主路线：Liri 内嵌真实 DSH 运行时（Host + Web 客户端），通过桥接把插件贡献接入 Liri。** A 不再作为主线（仅在 P0 发现嵌入运行时不可行时回退评估），C 放弃。

理由：
1. 用户要求“不改代码就能加载运行 + 希望支持 WebUI 插件”。只有真实 DSH 运行时能同时满足 Host 插件、行为钩子和客户端 UI 插件原样运行。
2. `@deepseek-ai/dsh` 已 MIT 公开发布且自带 `dsh-web-app`（web 客户端 + 全部客户端基座插件）与 `dsh-plugin-manager`，嵌入可行性成立（P0 验证真实启动与 profile 隔离）。
3. 把桥接层做薄：DSH 负责“插件标准 + 运行”，Liri 负责“能力消费 + 权限审批 + 自己的 UI/agent loop”，边界清晰、随 DSH 升级成本低。

---

## 五、目标架构（嵌入真实 DSH 运行时）

```text
┌──────────────────────────── Liri（主进程，既有架构不变）────────────────────────────┐
│  Agent Loop │ ToolRegistry/ToolManager │ Skills │ Prompt │ Commands │ MCP │ Session │
└──────▲───────────────────────────────────────────────────────────────────▲──────────┘
       │ 能力桥接：DSH Host 插件贡献的 tools/skills/commands/MCP/prompt 条目    │ 权限/审批/沙箱
       │ （调用仍经 Liri 工具治理链，TG01–TG09）                                │ （不变）
┌──────┴─────────────────── packages/dsh-compat（适配/管理包）────────────────────────┐
│  - 生命周期管理：拉起/监控/重启嵌入 DSH 运行时，健康检查，失败隔离                │
│  - Profile 管理：Liri 数据目录下专用 DSH profile、bundle 安装/启停/更新/锁        │
│  - 能力桥接：DSH → Liri（工具/技能/命令/MCP/提示条目）；Liri → DSH（模型/凭据/工作区）│
│  - 权限映射：DSH 侧审批/工具风险 ↔ Liri 权限链；审计事件落 Liri 日志              │
│  - 诊断：版本门禁、服务缺失、启动失败、兼容级别报告                               │
└──────┬──────────────────────────────────────────────┬─────────────────────────────┘
       │ 子进程（真实 @deepseek-ai/dsh，独立 Node 运行时）  │ 嵌入 UI（Liri Workbench 面板）
┌──────┴──────────────────────────┐      ┌──────────────┴─────────────────────────────┐
│ DSH profile + plugin-manager    │      │ DSH Web 客户端面（dsh-web-app/dist）         │
│ Cordis Loader + Host 插件(原样)  │◄────►│ Client/UI 插件（dsh.client/slots，原样）    │
│ 版本门禁/构建审批/HMR/锁（原样）  │      │ 所有 DSH WebUI 面板/装饰/设置页              │
└─────────────────────────────────┘      └────────────────────────────────────────────┘
```

设计原则：
- **插件标准只由真实 DSH 实现**：Liri 不复制 Cordis/patch/服务语义；DSH 升级 = 升级依赖版本 + 跑兼容测试。
- **Liri 边界不变**：桥接进 Liri 的工具仍走 Liri 风险分档/审批/沙箱；MCP 配置最终经 Liri MCP 管理器/桥接。
- **贡献只增不改 L0**：提示条目等贡献不允许覆盖 Liri 的系统提示固化段。
- **失败可诊断、可回滚**：运行时启动失败不拖垮 Liri；单个插件激活失败隔离并展示原因；卸载/禁用清理零残留。
- **配置隔离**：Liri 专用 DSH profile/数据目录（经 `@openliri/infra/environment`），不动用户已有 `~/.dsh`；不向插件暴露无关凭据（ambient env 清洗，凭据走显式模板/provider）。

---

## 六、改造落点（模块级）

### 1. 新包 `packages/dsh-compat`（核心）

| 子模块 | 职责 | 备注 |
|---|---|---|
| `runtimeSupervisor/` | 定位/拉起/监控/重启真实 `dsh` 进程或 `profile-boot`；端口、stdio JSON-RPC、健康检查、退出码/日志采集 | 子进程隔离；崩溃自动恢复；P0 确定用 CLI 还是 `@deepseek-ai/dsh/profile-boot` 编程式启动 |
| `profile/` | Liri 托管 DSH profile 目录、`package.json` bundles、锁、安装/卸载/更新；驱动官方 plugin-manager（CLI/API） | 不手写 `~/.dsh`；隔离现有用户 profile |
| `bundleRegistry/` | 读取已装 bundle 的 manifest/locale/icon/detail 与插件/服务状态，统一展示给 Liri 插件管理页 | 不重实现安装逻辑 |
| `bridge/` | DSH Host 插件贡献 → Liri：tools（经 Liri 工具治理）、skills、commands、MCP 注册/配置、prompt 条目；反向 Liri → DSH：模型凭据/工作区根/授权 | 走 SDK JSON-RPC/官方 host 服务接口；禁止直接读插件内部文件偷状态 |
| `permission/` | DSH 审批/工具风险 ↔ Liri 权限链映射；下放拒绝、审计记录 | `TG01–TG09`；插件自报只读不放行 |
| `webui/` | 在 Liri Workbench（`iframe`/`webview`）面板中承载 DSH Web 客户端面；面板生命周期、会话/主题/语言透传 | 复用 Liri 既有 Workbench 扩展机制（`packages/workbench-sdk` 的 `ui.mode: iframe/webview`）与导航注册 |
| `diagnostics/` | 版本兼容矩阵、服务/插件不支持原因、日志导出 | 供 CLI/UI |

**明确不做的**：不自己实现 Cordis 服务/事件语义；不自己实现客户端模块表与 slot 运行时（U2 另议）；不抄 DSH Loader/patch 实现。

### 2. app 接入层

- 新增 `app/src/plugins/dsh/`（管理门面、CLI/HTTP 端点、与现有 `PluginHost` 并列装配）。
- 插件管理 UI/CLI 增加 DSH 来源：安装、启用/禁用、卸载、更新、查看元数据/诊断/兼容级别；**两套清单模型不合并**。
- DSH Web 面板入口：在 Liri Workbench 注册“DSH 插件/工作台”入口（iframe/webview），承载嵌入的 DSH Web UI。
- 配置与凭据：Liri 模型/凭据/工作区根注入 DSH 运行时（必要时通过 Liri 的凭据 provider 或专用 profile 配置）；不落明文、不把无关 env 给子进程。
- 工具治理：动态注册工具补运行时声明/风险分档校验路径（`lint:tool-risk`/`lint:tool-schema` 的运行时对应）确保 `TG06/TG07` 不被插件绕过。

### 3. 依赖与构建

- 依赖 `@deepseek-ai/dsh`（锁版本）或其拆分包；为嵌入运行时准备/复用 Node 运行时（DSH 要求 `node ^24.22.3 || >=26.13.1`；若 Liri 桌面自带 Node/Electron 需确认版本或随包携带 Node）。
- P0 验证：npm 包完整性/MIT 许可合规、启动耗时与体积、Windows 下子进程/端口/路径行为、DSH profile 与 Liri 数据目录隔离。
- 版本基线：以嵌入的 `@deepseek-ai/dsh` 版本作为 `compatDshVersion`；已确认以 npm 公开的 `0.4.0-rc.2` 为起始基线并锁定（本机 `0.2.2-rc.5` 仅作参照；P0 验证不可行时回退并记录原因）。

### 4. 现有能力接入点

- 工具：`app/src/tools`（`ToolManager`/`ToolRegistry`/`ToolManagerUtils`）、`packages/tool`；权限/审批/沙箱链不变。
- MCP：`packages/mcp`（`MCPServerManager`/`MCPConnectionManager`）及 `app/src/tools/packs/*McpBridge.ts`。
- 技能/提示/命令/会话/模型：Liri 现有 skills、`PromptVersionManager`、commands、`app/src/chat/sessions`、`app/src/ai`（K2 seam 适配）。
- 基础设施：`Logger.ts`、`handleError()`、`@openliri/infra/environment`、`configManager`。
- Workbench UI：`packages/workbench-sdk`（`WorkbenchUiMode: iframe/webview/declarative/trusted`）与 `app/src/extension/`（`WorkbenchExtensionHost`）。

---

## 七、Host 插件能力桥接与边界（保证不改代码）

| 插件贡献 | 在 DSH 运行时的行为 | 对 Liri 的桥接 |
|---|---|---|
| 工具（`ctx.tools`） | 官方注册/执行/工具列表 | 桥接进 Liri `ToolRegistry`，Liri 调用仍走风险分档/审批/沙箱；工具命名稳定映射 |
| 技能（`ctx.skills` provider） | 官方技能注册表 | 同步进 Liri 技能面（如 superpowers 技能可在 Liri 使用） |
| 提示条目（`ctx.systemPrompt`） | 贡献到 DSH 会话提示 | 只把允许的贡献条目并入 Liri 提示；禁改 L0 |
| 命令（`ctx.commands`） | 官方命令注册 | 桥接为 Liri 命令或面板入口 |
| MCP（`dsh-mcp-client`/`mcpManager`） | 官方 MCP client 连接 | 把 server 配置接入 Liri MCP 管理器/桥接；token 等敏感值走凭据引用 |
| 配置（`Config` schema / `${credential:REF}`） | 官方配置编辑/凭据解析 | 经 Liri 配置存储/凭据 provider；schema 从插件读取用于渲染 |
| 行为钩子（C2：工具拦截/会话事件） | 在 DSH 的 agent loop/session 内完全生效 | **边界**：这些钩子作用于嵌入 DSH 运行时自己的会话与工具执行，不会自动改变 Liri 自己的 agent loop/会话；若要让 Liri 主流程也受约束，属于后续“把 Liri 工具/会话执行代理给 DSH 运行时”的更深集成（本期不做，文档化边界） |

---

## 八、WebUI 面板插件支持评估（重点回答）

结论分两层：

### U1（推荐，可行，能支持“全部”未修改 UI 插件）：嵌入真实 DSH Web 客户端面

- 做法：Liri 子进程启动真实 DSH（含 `dsh-web-app`），在 Liri Workbench 里以 `iframe`/`webview` 面板加载该 DSH Web 界面。
- 为什么能原样支持：DSH 客户端插件依赖 `window.__ModuleLoader__`（lazy-CJS 模块表）、`require('react')`、`ctx.slots.inject/register`、`dsh.client.inject` 指向的 DSH 客户端基座插件（如 `@deepseek-ai/dsh-client-ui-conversation`）、以及 DSH Host 的 remote API。嵌入真实 DSH Web 客户端面后，这些全部由 DSH 自己提供，插件**一字不改**即可渲染与工作。
- 代价/边界：
  - 这些 UI 面板渲染在“DSH 面板”内部（DSH 自己的会话/设置/侧栏 chrome），**不是**直接织入 Liri 原生聊天界面；插件给 DSH 会话做的装饰只出现在该面板内。
  - 需要处理 DSH Web 的鉴权/端口/跨源与 Liri iframe 安全策略（同源或受控 sandbox + postMessage；P0 验证）。
  - 需要让 DSH 面板能工作所需的模型/账号/工作区配置（否则 UI 能显示但会话功能不可用）；由 Liri 注入其配置/凭据。
- 结论：**要“所有 WebUI 面板插件不改代码都能跑”，U1 是唯一现实可行路径**，纳入本期目标（P2/P3）。

### U2（可选，高成本、只能覆盖子集）：在 Liri 原生 UI 中重建 DSH 客户端运行时

- 需要实现：`__ModuleLoader__` lazy-CJS 浏览器模块表、客户端 Cordis Context/生命周期、slot registry + DSH slot 名称与 props 契约（`conversation.composer.dock`、侧栏、设置页等）、客户端服务（locale/theme/resources/shortcuts/connection/remote/telemetry…）、React 模块表、`dsh.client.inject` 基座插件的等价物，以及 DSH Host remotes 的等价 API。
- 现实限制：插件往往 inject DSH 自己的客户端基座插件（例如 `@deepseek-ai/dsh-client-ui-conversation`）并依赖其 slot props/remote 数据；Liri 主界面不是 DSH 的 slot 树结构，想“全部插件原样出现在 Liri 原生界面”等同于把 Liri 前端改造成 DSH Web UI，不现实。
- 可行范围：仅对“自包含、只依赖 Liri 愿意提供的那几个 slot/服务”的插件子集（如独立的设置页/装饰件），逐 slot 适配，作为 U2 渐进项，不承诺全量。
- 结论：不纳入首期硬目标；若后续确有把 UI 插件原生嵌进 Liri 主界面的需求，再按具体插件清单立项（“按插件反推要补哪些 slot/服务”）。

---

## 九、权限、安全与隔离

- **信任声明**：DSH Host 插件在嵌入 DSH 运行时内可执行任意 JS 代码；安装/启用需显式用户确认并标注信任级别。
- **执行边界**：桥接进 Liri 的工具调用/ MCP 启动/文件/Shell 操作一律经 Liri 权限/审批/沙箱/审计；插件自报只读不直接放行（TG01/TG05）。
- **子进程隔离收益**：DSH 运行时独立进程 + 专用 profile + 清洗后的 env；崩溃不拖垮 Liri；凭据不默认透传。
- **供应链**：官方 plugin-manager 的锁/构建脚本审批/版本门禁/签名沿用；Liri 侧补充来源与安装确认审计。
- **L0 不可篡改**：提示只接受条目贡献；Liri 侧过滤/校验 DSH 提示贡献。
- **审计与可观测**：安装/启动/激活/工具调用/权限拒绝/卸载落 Liri 日志与事件，支持诊断导出。

---

## 十、分阶段计划与验收

### P0 决策与可行性 Spike（不写产品代码）✅ 已完成（2026-12-31，实测记录与参数定稿见 `.trae/specs/liri-dsh-compat-adr-20261231.md`）
- 已验证：`@deepseek-ai/dsh@0.4.0-rc.2`（npm，MIT）可安装并在隔离 `DSH_HOME`/profile 下启动 Web；本机 Node 24.18.0 不满足 engines，托管 Node 24.22.3 正常；未修改 Host fixture bundle 可装/可激活/可卸载且日志可见 `active`/`disposed`；未修改 Client/UI fixture（`dsh.client` + `__ModuleLoader__` + `ctx.slots`）自动进入 DSH Web 启动插件组合包并可取回；无 token/错 token 访问 DSH Web 返回 401；iframe 响应头未见 X-Frame-Options/CSP。
- 关键实现约束：pnpm workspace 需 `-w`；本地目录安装为 `link:` 导致插件运行时依赖解析失败，生产用 tarball/registry 安装；Windows 下父进程退出不会结束 Node 子进程（需进程树/Job Object 管理）；DSH Web 需 runtime token 且应由 Liri 同源反向代理注入。
- 产出：`.trae/specs/liri-dsh-compat-adr-20261231.md`、`.trae/plans/liri-dsh-plugin-compat-p0-20261231.md`、fixture bundle `.trae/fixtures/dsh-compat/{host-tool,web-panel}`。
- 新增待确认（来自 builder-check，ADR §四，已给建议默认，不阻塞 P1 基础工程）：嵌入运行时执行把关边界、DSH 插件 MCP 连接 owner、DSH 遥测/上传/模型外联控制、嵌入面板插件安装/配置/信任入口、UI 平台范围（仅 web）、分发形态（桌面优先、默认关闭按需启用）。
- 验收：P0 技术验收已通过（Host/UI fixture 未修改加载证据）；真实第三方 bundle（`liri-dsh-plugin`、`dsh-superpowers`）与 Workbench iframe 实际渲染留 P1/P2 补验。

### P1 运行时托管与 Profile/Bundle 管理（C0）✅ 主体完成（2026-12-31，证据见 ADR §二/§四点五）
- 已落地 `packages/dsh-compat`：`runtimePaths`（隔离布局 + profile 名保留名校验）、`version`（Node engines 判定）、`dshCli`/`profileManager`（`ensureProfile`/`readProfileManifest`/`setBundleSelected`/`addBundle`/`removeBundle`，固定 `-w`、失败 `DshCompatError`）、`runtimeInspector`（版本/文件 fail-closed 诊断）、`runtimeSupervisor`（官方 CLI 子进程、就绪 URL 解析、token 全量脱敏、`getConnectInfo()` 授权取用、Windows 进程树终止、超时/早退/缺文件处理）。
- 验证：包测试 19 pass（+1 env-gated skip）；真实 `@deepseek-ai/dsh@0.4.0-rc.2` 集成测试 1 pass（启动→303 token 换 cookie→200→停止无残留端口）；版本门禁拒绝已实测（`engines.dsh: >=9.0.0` 被官方拒绝并回滚，原因可读）；用户 `~/.dsh` 未触碰；相关门禁（tsc/arch/package-graph/package-independence/eslint-coverage/infra/file-size）通过。
- 待补（P1b/P2 前）：`bundleRegistry` 元数据读取与 app 层装配（`@openliri/infra/environment` 解析 dataRoot）；`liri-dsh-plugin@0.1.0` 因 peer `@deepseek-ai/dsh-mcp-manager: ^0.3.0-rc.4` 不匹配 0.4.0-rc.2 被版本门禁拒绝（另有 cordis peer 冲突）——需更新该插件 manifest peer 范围（不改代码）或走精确版本豁免后再做配置型 bundle 验收；真实第三方 bundle（`dsh-superpowers`、`liri-dsh-plugin`）smoke 留 P2。

### P2 Host 能力桥接（C1）与 WebUI 面板（U1）🟡 进行中（2026-12-31，证据见 ADR §四点六）
- 已完成（本轮）：DSH 侧桥接 bundle `packages/dsh-compat/dsh-bridge`（`@openliri/dsh-bridge`，loopback HTTP + `x-liri-bridge-token`；`GET /snapshot` 返回 tools/skills 摘要、`POST /tools/call` 经 `ctx.tools.execute` 执行、`POST /skills/get` 读技能正文；info 文件只写 `{url,pid}` 不写 token）；Liri 侧 `DshBridgeClient`（`getEndpointStatus`/`snapshot`/`getSkill`/`callTool`，超时与 `DshCompatError('BRIDGE_FAILED')`）、`ensureBridgeBundle`（自动装入隔离 profile 并选中）、`DshBridgeSession`（生成一次性 token/env/就绪文件等待/失败清理）。
- 实测：真实 DSH 0.4.0-rc.2 集成测试 → 启动嵌入运行时含 bridge bundle，`/snapshot` 命中未修改 Host fixture 工具 `liri_fixture_ping`，`callTool` 返回 `pong:hello`，`stop()` 后无残留进程；单测 25 pass（+2 env-gated skip）。
- 已补充（Liri 适配层）：`dshToolAdapter`（`dsh__<name>`、默认保守风险 `write`、可选 `authorize` 门禁、DSH→Liri ToolResult 映射）、`dshSkillAdapter`（快照+逐条正文加载、warnings 不中断）、`dshWebAuth`（token→303/200+Set-Cookie 会话交换与带 cookie 取页）；实测单元 35 pass，真实集成通过 Liri 适配器调用 `dsh__liri_fixture_ping` 得到 `pong:hello`。
- 已补充（app 装配 + Workbench 面板）：`@openliri/dsh-compat` 改归 service 层；`app/src/runtime/dshCompatRuntime.ts` 单例门面（feature flag `LIRI_DSH_COMPAT_ENABLED=true` 默认关闭）；`app/src/entrypoints/dshCompatStartup.ts` 在 deferred prefetch 中把 `dsh__*` 工具注册进 `globalToolManager`（走 Liri 权限分档/审批）并把 DSH 技能注册进 `skillRegistry`，shutdown 清理；`GET /v1/dsh-compat/panel`（admin 读）返回嵌入式 DSH Web URL；客户端 `/workbench/dsh` 页面（iframe）+ `wb-dsh` 导航 + i18n + 处置台账。实测：app/client `tsc` 通过、client nav 测试 26 pass、i18n 100%、app eslint 0 错、lint:arch 0 警告；真实嵌入 DSH 经该门面跑通 303→cookie→200 与 snapshot 5 tools；路由实测返回 200/enabled/url。
- 已补充（第三方 bundle 与权限链验收）：修复 bridge `inject: ['tools','skills']`；`@blugart-dev/dsh-superpowers@1.0.1` 未修改装入 0.4.0-rc.2，bridge 返回 20 个技能正文，app 装配探针显示 Liri `skillRegistry` 含 `brainstorming`/`test-driven-development`（size=20）且可取 17KB 正文；`globalToolManager` 含 `dsh__liri_fixture_ping` 等 5 个工具，经 `executeTool` 调用返回 `TOOL_APPROVAL_REQUIRED`（Liri 人工审批链生效）；兄弟仓库 `liri-dsh-plugin` peer 范围更新（cordis `>=4.2.1 <5.0.0`、mcp-manager `>=0.3.0-rc.4 <1.0.0`，自身测试 10 pass）后成功装入 0.4.0-rc.2 profile 并通过启动/bridge 集成。
- 已补充（完整应用启动端到端）：`bun run src/main.ts daemon` + `LIRI_DSH_COMPAT_ENABLED=true` 实测启动日志 `DSH 兼容桥接已装配 tools:5 skills:5`，`GET /v1/dsh-compat/panel` 200 返回带 token URL，`POST /v1/system/shutdown` 202 后进程 exit 0 且监听端口清零；修复 DSH 技能与 Liri 内置同名（如 `office`）覆盖问题——注册前 `skillRegistry.has()` 跳过并 warning。
- 已补充（面板 token 收紧）：新增 `DshWebProxy`（服务端 token→cookie、loopback 代理、HTTP + WebSocket 转发、Host/Origin 改写满足 fence），app runtime 已接入，面板 URL 不再含 token；真实 DSH 经代理页面 200/`__DSH_BOOT__`、`/api/` 404（fence 放行）、stop 后端口关闭；proxy 单测 4 pass（包总 39 pass）。
- 已补充（可视化渲染）：Playwright headless Chromium 经 `DshWebProxy` 打开嵌入 DSH Web → 200/标题 DeepSeek Harness/控制台错误 0；未修改 UI fixture 插件注册的徽标（`circle[fill="#247bbf"]`）在真实页面 DOM 中渲染（count=1，截图 `.screenshots/dsh-panel-after-continue.png`）；UI 插件渲染链路验证通过（`conversation.composer.dock` 未登录时 composer 未挂载，fixture 同时注册 `shell.overlay`）。

### P3 行为钩子边界与深度集成（C2）🟡 进行中
- 已完成（2026-12-31）：bridge `/snapshot` 暴露 `commands` 摘要（实测 3 个命令；仅可读枚举，未映射执行）；新增 config-only MCP bundle fixture + stdio MCP server fixture，实测 `@deepseek-ai/dsh-mcp-client` 配置行自动连接并把工具注册进 DSH `ctx.tools`，bridge snapshot/callTool 返回 `mcp:hello`（`LIRI_DSH_IT_EXPECT_MCP_TOOL=fixture_echo` 通过）。
- 明确并验证 C2 钩子在嵌入 DSH 运行时内生效；评估是否需要把 Liri 侧的工具执行/会话事件代理给 DSH 运行时（更深集成，单独决策）；扩展配置/凭据注入。
- 验收：`dsh-superpowers` gate 类插件在 DSH 面板内行为与 DSH 一致；文档明确 Liri 主 agent loop 与 DSH 运行时的边界。
- 已完成（2026-12-31 续）：`GET /prompt` 暴露 systemPrompt 装配结果（实测 8 sections/6 contexts，warnings 空）与 `DshBridgeClient.getPrompt()`；新增 `policy-deny` fixture（`ctx.tools.guard`）并在 `liri-policy-test` profile 实测经 bridge 调用 `liri_fixture_ping` 返回 `isError:true`/`denied by liri fixture guard`——C2 行为钩子（guard/pre-execute 管线）对桥接调用生效。
- 已完成（2026-12-31 续 2）：模型凭据注入——Liri `ModelRegistry` 已配置 Provider API Key → DSH 环境变量（DeepSeek/OpenAI/Anthropic/Gemini/Moonshot/xAI/SiliconFlow，仅注入未设置项，值不落日志），`dshCompatStartup` 启动时传入，可用 `LIRI_DSH_COMPAT_INJECT_PROVIDER_KEYS=false` 关闭（单测 2 pass）。
- 已完成（2026-12-31 续 4）：自定义 Provider/企业网关支持通过 `LIRI_DSH_COMPAT_EXTRA_PATCHES` 传入 DSH 原生 patch（`@deepseek-ai/dsh-llm-pi-ai/provider` 行，不覆盖 `providers` 字典）；缺失文件 fail-fast；实测注入 provider 行后 dump-config 可见且 DSH 正常启动（proxy 200）；`providerEnv` 映射补 `grok`。
- 已完成（2026-12-31 续 5）：superpowers gate 嵌入实测——`liri-thirdparty` + extra patch 启用 gate 后日志 `armed: gate on, escape hatch resolved`，`/prompt` 含 `superpowers-gate`/`superpowers-bootstrap`，skills 21、warnings 0（证明 gate 可在嵌入 DSH 内激活/武装；面板内真实模型 write 拒绝未端到端演练）；README 收录启用示例。
- 已完成（2026-12-31 续 6）：commands 执行桥接——`POST /commands/execute`（临时 DSH Agent + `ctx.commands.execute` + 30s 超时 + dispose）与客户端 `executeCommand`；实测 `/permission` 成功返回当前 preset、未知命令 `executed:false`；未映射为 Liri 斜杠命令/模型工具（保留审批链边界）。
- 已完成（2026-12-31 续 7）：Liri `custom` 类型 Provider 自动生成 DSH `llm-pi-ai/provider` 路由（读 `ProviderManager` + `modelPricingService`，凭据走 `LIRI_DSH_LIRI_CUSTOM_<ID>_API_KEY` env 不进补丁文件；runtime 写 0600 补丁文件并排在 extra patches 之前）；实测生成补丁经真实 DSH 启动 proxy 200；生成器单测通过（包 56 pass / 2 skip）。后续已补真实 DB 端到端：HTTP 创建 custom provider + model 后重启 daemon，自动生成 liri-providers.patch.yml 并正常启动桥接/panel 200（overlay/ollama/llamacpp 同步支持）。
- 已完成（2026-12-31 续 8）：DSH 命令可选暴露为 Liri 工具 `dsh__slash_command`（`LIRI_DSH_COMPAT_EXPOSE_COMMAND_TOOL=true` 开启，write 风险走 Liri 审批链；默认关闭）；daemon 实测 tools:6/panel 200；单测 2 pass（包 58 pass / 2 skip）。
- 已完成（2026-12-31 续 9）：README 增加“Liri 主 agent loop 与嵌入 DSH 运行时边界”章节（两条独立执行链/工具审批顺序/技能与命令/prompt/C2 钩子边界/不做反向导出）；自定义 Provider 自动路由扩展至 `custom`/`ollama`/`llamacpp`。
- 已完成（2026-12-31 续 10）：superpowers gate 端到端拒绝实测——嵌入 DSH 内临时 write probe 工具 + 临时 Agent：`superpowers-gate: denied write`，`src/probe.ts` 被拒（isError true，提示先加载 skill），`docs/superpowers/plans/probe.md` artifact 豁免放行；P3 验收“dsh-superpowers gate 类插件在嵌入 DSH 内行为一致”已闭环（skill 解锁路径未单独演练）。
- 用户确认（2026-12-31）：DSH 斜杠命令维持可选 `dsh__slash_command` 工具、默认关闭，不映射进 Liri 原生斜杠命令系统；默认基线保持 `0.4.0-rc.2`；P4 暂不启动（UI 插件走 U1）。
- 已完成（2026-12-31 后续）：A 方案默认内建懒启动——DSH 兼容随 Liri 默认打包，面板入口默认可见，启动时仅注册懒启动器；首次打开面板触发按需启动/自动预置，客户端轮询状态并支持错误重试，kernel 零改动；实测默认懒启动 ready/代理页面 200、`LIRI_DSH_COMPAT_ENABLED=false` disabled、空目录 + `AUTO_PROVISION=false` 进入可重试 error。
- 已完成（2026-12-31 续 14）：非 custom 特殊 Provider 凭据 env 映射补 azure/vertex/bedrock（对齐 pi-ai env-api-keys）。
- 已完成（2026-12-31 续 15）：azure/vertex/bedrock 自动生成 pi-ai catalog 路由行（azure 带 baseURL；vertex/bedrock 继承目录端点/模型；无凭据时省略 apiKeyEnv 支持 ambient）；真实 DB azure provider 端到端验证通过（补丁生成 + DSH 启动 panel 200）；单测 61 pass / 2 skip。
- 已完成（2026-12-31 续 16）：标准 Provider（openai/deepseek/anthropic/google/moonshot/grok）也自动生成 catalog 行（带 Liri baseURL），Liri ProviderType 全覆盖；实测默认 DB deepseek/google/openai 生成对应行，DSH 启动 warnings 0、panel 200。
- 剩余：其他非 Liri ProviderType 的自定义网关（手工 extra patch/自定义 Provider 自动生成兜底）；GitHub 远端 Actions 实跑确认（需推送后触发）。

### P4 原生 Liri UI slot 适配（U2，可选/按需）
- 仅在确有需求时立项：按目标插件清单反推需实现的 DSH client 服务与 slot 子集，在 Liri 前端提供对应 host 容器。
- 验收：只承诺清单内插件；其余 UI 插件仍走 U1。

### P5 版本升级与长期维护 🟡 文档已落（CI 待接入）
- 另已落地：运行时自动预置（npm 安装托管 Node/DSH，默认关闭 `LIRI_DSH_COMPAT_AUTO_PROVISION=true` 开启，单测 6 pass；全新目录真实联网预置已实测成功，且 app runtime 空数据目录自动预置路径实测 148s 后 bridge/proxy 页面 200）；合规加固补丁（默认禁用 DSH 遥测/会话日志上传 5 行；`LIRI_DSH_COMPAT_HARDENING=strict` 额外禁用 DSH 插件安装/推荐 UI 与账号设置/通知 UI 5 行；`--patch` 覆盖层，实测 dump-config 均 disabled 且代理页面可启动；strict 下 headless Chromium 渲染 0 错误）。
- 已落 `packages/dsh-compat/README.md`：版本基线、运行时布局、模块职责、Liri 启用方式（`LIRI_DSH_COMPAT_ENABLED=true`）、单测/集成测试 env、DSH 升级步骤（锁版本→更新常量→校验 bridge 依赖 API→更新 fixtures/第三方 bundle→重跑门禁并记录矩阵）、已知边界与未做项。
- 已完成（2026-12-31 后续）：全新隔离目录真实 npm 自动预置成功（145s，Node v24.22.3/DSH 0.4.0-rc.2）并在新 runtime + 新 profile 上通过 bridge/runtime env-gated 集成测试（2 pass）；新增 `.github/workflows/dsh-compat.yml`（Ubuntu + Node 24.22.3 + pnpm 9.15 准备托管 runtime + 单测 + 真实集成 smoke，YAML 本地校验/`lint:gate-parity` 通过，远端未运行）。
- 已完成（2026-12-31 续 3）：兼容矩阵自动化（`compatibility.ts` + 单测强制基线对应 verified 条目）与 README 升级/弃用策略；superpowers gate 行为边界文档化。
- 已完成（2026-12-31 续 11）：多版本矩阵实测——`0.4.1-alpha.1` bridge snapshot/prompt/commands execute + app runtime 代理页面 200，已登记为 verified；`runtimeInspector` 默认接受任意 verified 版本。
- 已完成（2026-12-31 续 12）：`0.4.1-alpha.1` 完整回归（host-tool/MCP/superpowers 19 技能/policy guard/superpowers gate 拒绝与豁免/命令执行/代理面板 headless 渲染 badge 1 且 0 错误）全部通过；默认基线仍维持 `0.4.0-rc.2`（alpha 为 verified 备选，是否切为推荐基线待决策）。
- 已完成（2026-12-31 续 13）：CI 工作流本地 WSL Ubuntu 端到端模拟通过（安装 Node/Bun/pnpm/DSH runtime → 包目录内单测 59 pass/2 skip → env-gated 集成 2 pass）；修复根 bunfig preload 依赖 app 导致干净检出失败（改包目录运行）与 runtime 集成测试未自建 profile（补 ensureProfile）。GitHub 远端 Actions 仍未实际触发，需推送后确认；工作区中与本任务无关的并发改动导致的 `lint:health`/`lint:tool-governance` 失败由对应负责人处理。

---

## 十一、测试与门禁

- 契约测试：真实 bundle fixture（安装/组合/激活/回滚/版本门禁/诊断/卸载清理）；
- 真实第三方 bundle smoke：`dsh-superpowers`、`liri-dsh-plugin`、带 `dsh.client` 的面板插件；
- 权限测试：插件工具经 Liri 审批拒绝即拒绝；MCP 启动走 LaunchGate；插件自报只读不绕过；
- UI 验证：嵌入 DSH Web 面板在工作台可加载、插件 slot 渲染、生命周期关闭清理；
- 架构门禁：`bun run typecheck:baseline`、`lint:arch`、`lint:infra`；README 变更遵守 `readme-maintenance.md`；
- 持久化：profile/bundle 状态跨重启一致（R08）；子进程退出/重启恢复测试。

---

## 十二、风险与缓解

| 风险 | 缓解 |
|---|---|
| 版本漂移（`@deepseek-ai/dsh` rc；本机 0.2.2-rc.5 vs npm 0.4.0-rc.2） | 锁定单一版本基线；CI 真实 bundle smoke；升级走专门阶段 |
| Node 运行时与打包（DSH 要求 Node 24+；Liri 桌面/Bun） | P0 确定随包 Node 或复用；子进程隔离降低耦合 |
| 运行时体积/启动耗时 | 按需启动、懒加载面板、健康检查与超时；评估拆分依赖 |
| 跨进程桥接语义边界（C2 钩子不作用于 Liri 主 loop） | 文档化边界；P3 再决策是否深度代理；不虚假承诺 |
| UI 插件只在 DSH 面板内渲染，不在 Liri 原生 chrome | 明确 U1/U2 边界；U1 满足“不改代码可运行”，U2 按需子集 |
| 安全（插件任意代码、凭据、子进程） | 独立 profile/进程、env 清洗、显式信任确认、审计、Liri 权限链不变 |
| 双插件体系复杂 | 统一管理入口分源展示；不合并清单/配置模型 |

---

## 十三、决策记录（2026-12-31 已按建议确认）

1. **版本基线**：✅ 按建议确认——P0 定版并锁定单一版本；优先以 npm 公开的 **`@deepseek-ai/dsh@0.4.0-rc.2`** 为起始基线（本机 `0.2.2-rc.5` 仅作参照）；若 P0 验证其不可行再回退 `0.2.2-rc.5` 并记录原因。
2. **Node 运行时交付**：✅ 按建议确认——**随 Liri 托管固定版本 Node 24+**（随包分发或受控运行时目录），不可用时回退检测系统 Node 并做版本校验（`^24.22.3 || >=26.13.1`）。
3. **U1 接受度**：✅ 按建议确认——**采用 U1**：WebUI 插件渲染在 Liri Workbench 的“DSH 面板”（`iframe`/`webview`）中，实现不改代码全覆盖；**U2（原生融入 Liri 主界面）本期不投入**，仅保留按需子集立项的可能。
4. **C2 深度边界**：✅ 按建议确认——本期只做“DSH 面板内行为完整 + 贡献桥接”，**不把 Liri 主 agent loop 代理给 DSH 运行时**；更深集成留 P3 再议。
5. **管理面**：✅ 按建议确认——DSH 插件与 Liri 插件**共用插件管理入口，但分源存储、分源展示**，不合并清单/配置模型。
6. **反向输出**：✅ 按建议确认——让 Liri 插件/能力以 DSH bundle 形式对外**不纳入本期范围**，列为后续增强。

> 以上为方案层确认；具体实现参数（端口/进程管理细节、Node 分发方式、面板鉴权方式等）由 P0 产出 ADR 后交由构建阶段决定。

---

## 十四、参考文件

- 本仓库：`.trae/specs/mcp-split-completion-dsh-compat-20261231.md`、`.trae/specs/liri-kernel-k2-seam-migration-20261231.md`
- Liri 现有插件体系：`packages/plugins/src/plugins/`（`PluginHost`、`PluginLoader`、`PluginTypes`、`PluginAbi`）、`packages/plugin-sdk/src/plugin-sdk/core.ts`、`app/src/plugins/`
- Liri 能力面：`app/src/tools/`（ToolManager/工具桥接）、`packages/mcp/`、`packages/kernel/src/core/`（`serviceContext.ts`、`capabilitySeam.ts`、`seamContracts.ts`）、`packages/workbench-sdk/src/manifest.ts`、`app/src/extension/`
- DSH 已安装版本：`@deepseek-ai/dsh@0.2.2-rc.5`、`@deepseek-ai/cordis@4.1.0`、`dsh-plugin-manager`/`dsh-mcp-manager`/`dsh-mcp-client@0.2.2-rc.5`
- DSH npm 元数据：`@deepseek-ai/dsh@0.4.0-rc.2`（MIT，`engines.node: ^24.22.3 || >=26.13.1`，含 `dsh-web-app`、`dsh-plugin-manager`、`dsh-client-ui-*`、SDK/headless profile）
- DSH 文档：安装内 `dsh-doc` 的 `references/host-plugin.md`、`ui-plugin.md`、`packages.md`、`plugin-development.md`
- 真实第三方 bundle：`@blugart-dev/dsh-superpowers@1.0.1`（profile `desktop`）、`openliri/liri-dsh-plugin@0.1.0`
