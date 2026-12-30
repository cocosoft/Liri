# 工作台其余模块 MCP 化与扩展化方案

> **状态**：✅ W0–W6 已落地（可选深化项见文末执行记录）
> **日期**：2026-12-30
> **输入**：[dev_docs/20261230/google建议.md](../../dev_docs/20261230/google建议.md)
> **基线**：办公/媒体已完成 T0–T10（`office-mcp` / `media-mcp` / 能力包生命周期 / `DROP_OFFICE`/`DROP_MEDIA` / Workbench Extension SDK R1）；本方案把同一套分层向工作台其余模块推广，但**不把所有模块都硬塞进 MCP**。
> **核心原则**：先区分 **执行面（MCP）**、**宿主生命周期（Host optional）**、**页面/交互（Workbench UI extension）** 与 **内核控制面（Kernel locked）**；MCP 不能替代 UI，UI 扩展不能替代宿主的权限/审批/审计/存储边界。

---

## 1. 结论摘要（先回答“其它模块能不能也 MCP 化”）

**能，但不是全部，也不应一次性全拆。** 对工作台现有入口逐项分类后：

| 处置 | 判断标准 | 代表模块 |
|---|---|---|
| **Kernel locked（永远留宿主）** | 会话/审批/权限/凭据/模型/扩展宿主/安全边界/事件与回放 | Chat、审批 Inbox、Settings/Models、Session/Inspector、Permissions、API Keys、OAuth、Terminal、Sandbox/Security、MCP/Plugins 管理、Files、Agent 编排 |
| **Host optional（留宿主，可裁剪/可显隐）** | 需要跨重启调度、DB、审批连续性、RAG 索引/上下文注入或宿主事件总线 | Cron、Workflows、Task Board、Auto-reply、Knowledge、Voice 生命周期、Buddy/Dream |
| **Domain MCP（执行面 MCP 化）** | 外部/领域执行能力，不直接持有会话/权限/密钥事实源 | 已做：Office doc/mail/calendar、Media image/video/audio；候选：Browser/Computer Use、mail-calendar-mcp、Notes 工具面、Evals 执行器（边界后置） |
| **Workbench UI extension（页面外置）** | 页面/导航/卡片/表单可独立打包，通过 HostBridge 访问宿主 | 首批试点：`wb-evals`、`notebook-notes`；后续：Office/Media/Voice 页面，Buddy/Dream 页面 |

**推荐节奏**：
1. 先用 `wb-evals`（或 `notebook-notes`）打通“官方 UI 扩展包”闭环；
2. 补齐 HostBridge 的上下文投递、主题、快捷键、作用域存储等“无缝体验桥梁”；
3. 再补 `mail-calendar-mcp`、Browser/Computer Use MCP 等剩余执行面；
4. 最后才迁移 Office/Media 的重型 UI 页面，避免一次性把前端交互面全部推进 iframe。

---

## 2. 现状盘点（以当前仓库为准，不按 Google 建议的抽象描述）

### 2.1 已有底座

- 能力包四态与动态加载：`app/src/tools/packs/CapabilityPackRegistry.ts`（`installed/enabled/loaded/unloaded`、in-flight drain、`TOOL_PACK_*` 兼容）。
- MCP Server：`packages/office-mcp`、`packages/media-mcp`；桥接：`app/src/tools/packs/officeMcpBridge.ts`。
- 工作台扩展协议 R1：`packages/workbench-sdk/src/{manifest,hostBridge}.ts`、`app/src/extension/{WorkbenchExtensionHost,WorkbenchExtensionMcp,ExtensionMarketplace}.ts`、`client/src/extension/{iframeBridge,ExtensionRuntime}.tsx`。
- 导航单一事实源：`client/src/config/navRegistry.ts`（`CORE_NAV_ENTRIES` / `EXTENSIBLE_NAV_SLOTS` / `CORE_LOCKED_NAV_IDS` / `ExtensionNavRegistry`）。
- 已存在可扩展槽入口：`notebook-notes`、`wb-evals`、`wb-workflows`、`wb-task-board`、`wb-autoreply`、`wb-browser`、`wb-voice-test`、`wb-liri`、`wb-buddy`；`wb-office`、`wb-media`、`wb-tts`、`wb-image` 当前仍是内置页面（有 `moduleId`，非 extensionSlot）。
- MCP 工具注册表/审批/风险：宿主 `ToolRegistry` + 工具治理矩阵；扩展 MCP 已接 `McpServerManager` 批准/指纹/清理。

### 2.2 当前未完成的三座桥（Google 建议中“体验割裂”的根因）

1. **Composer Bridge**：扩展内选中的邮件/表格/文本无法标准化投递到主对话输入框。
2. **Host Bridge 纵深**：现有 `HostBridgeMethod` 只有 `listTools/callTool/getScopedConfig/openArtifact/navigate`；缺主题令牌透传、热键透传、作用域存储、深度链接/“在扩展中打开”。
3. **全栈包与引导**：没有统一的 `.liri-pack` 打包/安装/卸载规范，也没有“未安装引导卡片 + 按需挂载”的完整流程。

### 2.3 现有导航入口与建议处置

| 入口 id | 工作台分组 | 建议处置 | 说明 |
|---|---|---|---|
| `wb-office` | modules | Domain MCP + 后续 UI 扩展 | 执行面已有 `office-doc` pack / `office-mcp`；UI 先保持内置，等官方 UI 包试点稳定后迁移 |
| `wb-media`、`wb-tts`、`wb-image`、`wb-voice-test` | modules/content | Domain MCP + 后续 UI 扩展 | `media-image/video/audio` 已有能力包与 `media-mcp`；页面先内置，Voice 后端可评估并入 media-audio |
| `notebook-notes` | modules | UI 扩展试点 + 可选 Notes MCP | 当前已有 `extensionSlot`；适合验证 HostBridge 存储/路由/iframe；Notes 工具面是否 MCP 化另行评估 |
| `knowledge` | modules | Host optional（不拆执行权） | RAG/索引/图谱/上下文注入强耦合宿主，保留宿主；最多把“检索/写入工具”投影为 MCP 供外部宿主用 |
| `projects`、`wb-files` | modules/content | Kernel locked | 工作区/项目/路径权限是安全边界，不外置 |
| `wb-agent`、`wb-council`、`wb-agent-advanced` | agent | Kernel locked | Agent 循环/角色/审批/策略必须宿主持有 |
| `wb-evals` | agent | **首选官方 UI 扩展试点** | 风险低、已有 `extensionSlot`、无宿主安全边界；执行器可后置 MCP 化 |
| `wb-cron`、`wb-workflows`、`wb-task-board`、`wb-autoreply` | automation | Host optional；Workflows/Task Board 可后续 UI 扩展 | 调度/恢复/审批留宿主；第三方只贡献节点/模板/连接器 |
| `wb-models`、`wb-skills`、`wb-mcp`、`wb-plugins`、`wb-terminal` | capability | Kernel locked | 控制面/安全边界禁止第三方替换 |
| `wb-browser` | capability | **Domain MCP 候选** | 浏览器驱动适合独立 sidecar；窗口/权限/审批/路径仍留宿主 |
| `wb-channels`、`wb-permissions`、`wb-apikeys`、`wb-oauth` | connect | Kernel locked | 渠道框架/权限/凭据控制面保持宿主 |
| `wb-dashboard`、`wb-usage`、`wb-logs`、`wb-sandbox`、`wb-security`、`wb-bg` | observability | Kernel locked | 观测/审计核心页；只开放 widget/面板扩展槽 |
| `wb-user`、`wb-help` | personal | Kernel locked UI | 账号/帮助壳留宿主 |
| `wb-liri`、`wb-buddy` | personal | UI 扩展候选（后续） | 不触碰控制面；可在 SDK/包体系稳定后迁移 |
| `chat`、`home`、`settings`、`notifications`、`workbench` | 全局/动作 | Kernel locked | 首屏/审批停靠栏/全局设置必须零延迟、强类型 |
| `wb-cron` 及审批流 | — | Host locked 执行 | MCP 不替代调度器；可开放任务模板插件 |

> 说明：`coreLocked` 是安全边界分类，不等同于“永远不能改 UI”；Kernel locked 模块可以通过内部组件拆分/懒加载瘦身，但不走第三方 iframe 替换。

---

## 3. 目标架构

### 3.1 四平面边界

```text
Kernel / Host Core（主包始终内置）
├─ Chat / Sidechat / Approvals / Settings / Models / Sessions / Inspector
├─ Permissions / API Keys / OAuth / Sandbox / Security / Audit / Terminal
├─ MCP / Plugin / Skill / Extension Host（生命周期/授权/清理）
├─ Projects / Files / Workspace 根与 PathGuard
└─ Cron / Workflows / Task 调度与恢复（宿主 optional 模块，可按变体裁剪）

Workbench UI Extension（前端扩展平面）
├─ 静态 UI bundle（iframe/webview/declarative/trusted）
├─ workbench.manifest.json（manifestVersion 1 演进）
├─ HostBridge RPC（capability token + 最小 scope）
└─ 受控静态资源托管 + 作用域数据目录

Domain MCP Execution（后端执行平面）
├─ 已有：office-mcp / media-mcp
├─ 待补：mail-calendar-mcp（SMTP/IMAP/CalDAV/ICS，credentials 由宿主注入）
├─ 候选：browser-mcp / computer-use sidecar / notes-mcp（按需）
└─ 统一 tools/resources/prompts、artifact 路径、结构化错误/取消

Distribution & Experience
├─ .liri-pack 全栈包（UI + 可选 MCP + skills + manifest）
├─ liri-pack.yaml 零代码组合包（Prompt + MCP 配置 + 权限建议）
├─ 未安装引导卡 / 按需启用 / 可卸载 / 脱敏诊断
└─ 主题/热键/Composer/Deep-Link 桥接
```

### 3.2 处置原则

1. **MCP 只承载执行**：执行工具、资源、提示词、artifact 输出走 MCP；会话、审批、权限、密钥、调度、回放、UI 状态不得外包。
2. **UI 走 Workbench Extension SDK**：页面与宿主 DOM/Store 隔离，跨边界只走版本化 RPC；禁止插件直接 import `client/src/stores/*`。
3. **默认精简 + 可见生态**：精简内核可以展示“官方便捷包”目录/占位入口（轻量元数据，不加载代码），用户点击后按需安装/启用；默认导航入口数不膨胀。
4. **双模式插件**：`liri-pack.yaml`（零代码：Prompt + 现成 MCP + skills）→ 同目录加 `ui/` + `workbench.manifest.json` 平滑升级为带 UI 的完整包。
5. **生命周期与清理复用现有机制**：扩展/MCP 的安装、批准、卸载、失败回滚、审计、in-flight drain 复用 WorkbenchExtensionHost 与 CapabilityPackRegistry 的成熟语义。

### 3.3 HostBridge 协议补强（v1 → v2，向后兼容）

在现有 `packages/workbench-sdk/src/hostBridge.ts` 上新增方法（建议版本化扩展，保留 v1 旧方法）：

| 方法 | 作用 | 所需 capability/scope | 安全要求 |
|---|---|---|---|
| `theme.get` / 宿主推送 `theme.changed` | 透传设计令牌（light/dark、accent、font） | `workbench.ui` | 只下发白名单 CSS 变量，不含宿主内部状态 |
| `hotkey.register` / `hotkey.forward` | iframe 内全局快捷键透传（Cmd/Ctrl+K、Esc、侧栏切换） | `workbench.ui` | 扩展只能注册声明过的快捷键；不能拦截审批/安全确认 |
| `composer.attachContext` | 将插件选中的内容/文件/表格挂到主对话输入框 | 新增 `composer`（或 `chat:send`） | 只追加用户可见上下文 Chip，不得自动发送；内容长度/类型校验 |
| `storage.get/set/delete/list` | 插件作用域 KV/文件路径 | 新增 `storage` | 物理隔离在 `~/.pyapp/plugin-data/<extensionId>/`；禁止主 DB/events.jsonl |
| `artifact.openInExtension` / `navigate` | AI 产物 Deep-Link 打开对应扩展并定位 | `workbench.ui` + `tools` | 扩展 id 必须已安装且获授权；参数 schema 校验 |
| `notification.show` | 统一通知/Toast（可选） | `workbench.ui` | 走宿主通知中心，限频与来源标记 |

同时：
- `HostBridgeCapabilityToken` 增加 `sessionId`/最小 `scopes` 已有；新增 `grantVersion` 或签发时间校验，能力变更/升级后重新批准；
- 所有新方法必须做 origin、版本、token、scope、参数 schema 五重校验；未知方法返回 `unknown_method`，不得回退到宿主内部调用。

### 3.4 `.liri-pack` 全栈包与 `liri-pack.yaml` 零代码包

```text
<name>-<version>.liri-pack (tar.gz / zip)
├─ workbench.manifest.json     # 现有 manifestVersion 1 扩展清单（含 ui/mcp/skills/capabilities/permissions/integrity）
├─ ui/                         # 可选：预编译静态 UI（index.html + assets/），由宿主鉴权路径托管给 iframe
├─ server/                     # 可选：MCP server 入口或启动声明（由 McpServerManager 拉起）
├─ skills/                     # 可选：SKILL.md / 提示词资源
└─ README.md / LICENSE
```

- 零代码 `liri-pack.yaml`（第一阶段可只支持声明式字段）：
  - `id/name/version/publisher`
  - `prompt` / `skills`
  - `mcpServers`（引用已有 server 或 stdio 启动声明）
  - `permissions` / `capabilities`（安装时展示，fail-closed）
  - 不写代码即可组合“Prompt + MCP + 权限白名单”；加 `ui/` 即升级为完整工作台扩展。
- 安装/启用/卸载原子化：校验签名/哈希/版本兼容 → 复制到扩展目录 → 注册 manifest → 启 UI/导航 → 拉起 MCP（走批准/指纹/进程清理）；卸载时清理导航、路由、iframe、MCP、缓存，**作用域数据目录按用户勾选决定是否物理删除**。
- 分发：本地路径/Marketplace 优先，后续支持 `liri plugin add github:user/repo`（开发模式需显式开关，生产强制签名/审核）。

---

## 4. 分阶段实施计划

> 以下任务按“每步可独立验证、可回滚”拆分；每个任务先写测试，再实现，再跑门禁并提交。未获批准前不写产品代码。

### W0：盘点与处置台账（不改行为）

**Files**
- Create: `.trae/architecture/workbench-module-disposition.json`
- Test: `app/tests/architecture/workbenchModuleDisposition.test.ts`

**Steps**
- [ ] 为 `navRegistry.ts` 中每个入口登记 `disposition`（`coreLocked | hostOptional | domainMcp | uiExtension`）、`extensionSlot`、`targetPack`、`mcpServer`、`stage`。
- [ ] 测试断言：所有 `CORE_LOCKED_NAV_IDS` 必须存在且 `disposition=coreLocked`；`extensionSlot` 只能落在 `EXTENSIBLE_NAV_SLOTS`；未分类入口 fail。
- [ ] 输出盘点报告（各模块代码体积/依赖/是否有 MCP/是否已有扩展槽），不改任何页面行为。
- [ ] 运行 `bun run typecheck`、`bun run lint:arch` 与新增测试，提交。

**Acceptance**：工作台入口 100% 有分类；后续迁移以台账为唯一事实源。

### W1：HostBridge 体验桥梁（SDK + 宿主实现）

**Files**
- Modify: `packages/workbench-sdk/src/hostBridge.ts`（新方法/类型/版本协商/scope 表）
- Modify: `app/src/extension/WorkbenchExtensionHost.ts`（能力词汇表/授权/审计）
- Modify: `client/src/extension/iframeBridge.ts`（宿主侧总线/主题/热键/事件）
- Test: `app/tests/extension/workbenchExtension.test.ts`、`client/src/extension/__tests__/iframeBridge.test.ts`

**Steps**
- [ ] 先写失败测试：未知 origin/版本/无 scope token 调新方法返回结构化错误；`composer.attachContext` 不自动发送；`storage` 拒绝 `../` 逃逸；主题消息不泄露宿主内部字段。
- [ ] 扩展 `HostBridgeMethod` 与 `WORKBENCH_EXTENSION_CAPABILITY_SET`（`composer`、`storage` 等），保持旧 manifests v1 兼容；更新 manifest 校验失败测试。
- [ ] 实现 `theme`、`hotkey`、`composer.attachContext`、`storage.*`、`artifact.openInExtension`/`notification.show` 的宿主侧适配与审计事件。
- [ ] 若新增权限导致旧 manifest 失败，采用版本化白名单（manifestVersion/apiVersion）而非放宽 fail-closed。
- [ ] 运行 typecheck + 扩展/客户端测试 + `lint:arch`，提交。

**Acceptance**：第三方 iframe 仅通过 HostBridge 即可完成主题同步、热键透传、上下文投递与作用域存储；核心页/密钥/DB 不可达。

### W2：`.liri-pack` 包格式、作用域数据与安装生命周期

**Files**
- Create: `packages/workbench-pack/`（包 schema/校验/解包/签名/目录布局）
- Modify: `app/src/extension/ExtensionMarketplace.ts`、`app/src/extension/WorkbenchExtensionHost.ts`
- Create: `app/src/extension/ExtensionStorage.ts`
- Test: `app/tests/extension/workbenchPack.test.ts`

**Steps**
- [ ] 测试先钉住：路径穿越/符号链接拒绝；签名校验失败拒绝；版本不兼容拒绝；卸载保留/清理数据两种路径；卸载无导航/进程/iframe 残留。
- [ ] 定义 `.liri-pack` 目录与 `liri-pack.yaml` schema/版本；宿主鉴权静态资源托管（CSP、origin、路径 canonicalize）。
- [ ] 实现作用域数据目录 `plugin-data/<id>/` 的 KV/文件 API 与清理选项；MCP 配置/启动复用 `McpServerManager`。
- [ ] 接入 marketplace 安装/升级/回滚审计；诊断包附带扩展清单/版本/健康/异常日志（脱敏）。
- [ ] 运行相关测试与安全扫描，提交。

**Acceptance**：一个第三方 `.liri-pack` 可安装、启用、升级、卸载，数据与进程零残留；精简内核不加载其 UI/MCP 代码。

### W3：首个官方 UI 扩展试点（推荐 `wb-evals`，备选 `notebook-notes`）

**Files**
- Create: `extensions/wb-evals/`（`workbench.manifest.json`、`ui/`、构建脚本/资源）
- Modify: `client/src/config/navRegistry.ts`（占位/卸载行为）、`app/src/extension/` 同步钩子、`client/src/extension/ExtensionRuntime.tsx`
- Test: `app/tests/extension/wbEvalsExtensionPilot.test.ts`、`client` 对应组件测试

**Steps**
- [ ] 写测试：默认未安装时占位入口不加载 UI 代码；安装/加载后动态出现导航；卸载后导航/iframe/缓存清理干净；manifest 不能覆盖核心 id/path。
- [ ] 将 `wb-evals` 页面迁为独立 UI bundle + manifest（声明 `extensionSlot: modules`、最小 capabilities/permissions、`mcp.servers` 可空）。
- [ ] 若页面需要工具调用，通过 `HostBridge.callTool`/宿主工具走权限/审批链，不 import `client/src/stores/*`。
- [ ] 保留旧入口回退开关（灰度），验证默认工作台入口数不增加、核心页无第三方注入。
- [ ] 运行客户端测试、扩展测试、typecheck 与门禁，提交。

**Acceptance**：`wb-evals` 作为官方扩展包可安装/卸载，行为 parity；其余模块可复制同一模板。

### W4：剩余执行面的 MCP 化（按优先级）

**优先级 1：`mail-calendar-mcp`**
- Create: `packages/mail-calendar-mcp/`（stdio MCP：SMTP/IMAP/CalDAV/ICS；tools/resources/prompts；工作区路径/roots 契约）
- Modify: `packages/office-mail`、`packages/office-calendar`、`app/src/tools/packs/officePacks.ts`（`office-mail-calendar` pack 的 MCP 优先桥接 + 内置 fallback）
- Test: `app/tests/mcp/mailCalendarMcp.test.ts`
- 验收：MCP 可用/不可用两路径；凭据仅经宿主 credential store/受控环境注入，不进 schema/日志；取消/超时/进程退出清理；旧工具名兼容。

**优先级 2：`browser-mcp` / Computer Use sidecar**
- Create: `packages/browser-mcp/`（或独立 sidecar 包）；宿主保留审批、窗口/权限、路径边界与 `tool_search` 桥接。
- 验收：默认不启动；首次启用/调用走批准；崩溃/超时结构化降级；不绕过 `sandboxCoversAsk`/TG01/TG02。

**优先级 3：Notes/知识工具面边界**
- 仅把可跨宿主的读写/导出工具封装为 MCP；RAG 索引/图谱/记忆注入/DB 事务仍留宿主；先做 spike 评估，不直接拆 `knowledge` 核心页。

**明确不做 MCP 化的模块**
- `cron`/`workflows`/`tasks` 调度恢复、`permissions`/`apikeys`/`oauth`、`models`/`skills`/`mcp`/`plugins` 控制面、`terminal`/`sandbox`/`security`、`session`/`inspector`/审批流、`projects`/`files` 边界。

### W5：Office/Media/Voice UI 扩展化（后置，按试点结果决定）

- 将 `wb-office`、`wb-media`、`wb-tts`、`wb-image`、`wb-voice-test` 从内置页面迁为官方 UI pack（优先 `wb-tts`/`wb-image` 低耦合页面，最后 `wb-office` 重型编辑器）。
- 使用 `DROP_OFFICE`/`DROP_MEDIA` 构建裁剪 + 独立 UI chunk 预算；默认导航占位/显示不增加默认工作台重入口；提供“未安装引导卡片（含包大小、权限说明、一键安装）”。
- 验收：默认 bundle 不含扩展 UI 代码；安装后 parity；卸载后无导航/iframe/MCP 残留；核心页不可覆盖。

### W6：分发与开发者工具（生态冷启动）

- `bun create liri-extension` 脚手架：React/Tailwind 模板、SDK 类型、Mock 宿主调试器、打包脚本。
- Marketplace 来源：本地目录、官方索引、GitHub 直连（开发模式显式开关）；官方/认证/社区徽章。
- 诊断/反馈：扩展健康状态进入 diagnostics；脱敏轨迹导出与 Badcase 回流（与现有 redaction/evals 对齐）。
- 门禁：禁止扩展包 import `client/src/stores/*`；SDK 公共面快照；manifest/权限白名单；包体积/启动图不变；包图/架构门禁同步。

---

## 5. 验收指标与门禁

1. **默认精简**：核心变体 bundle 不含任何官方 UI 扩展包代码；默认启动图/入口数不增加（占位目录仅轻量元数据）。
2. **按需加载**：首次点击/意图触发才拉取/加载对应 UI chunk 与 MCP 进程；卸载后工具、UI、进程、监听器、缓存清理完整。
3. **安全边界**：第三方 manifest 不能覆盖核心 id/path；iframe sandbox/CSP/origin/token/scope 全 fail-closed；凭据不入 manifest/页面/日志；扩展后端不能绕过宿主审批/沙箱。
4. **数据隔离**：插件只能访问作用域数据目录；卸载可显式清理；主 `app.db`/`events.jsonl` 不可直写。
5. **跨宿主复用**：MCP Server 仍可用标准 MCP client 独立冒烟（initialize → tools/list → tools/call → cancel/error/resources）；UI 扩展通过 SDK 契约独立打包。
6. **门禁**：新增架构/边界测试进入 `lint:arch` 或 `ci`；每次迁移保持 `typecheck`、`lint:arch`、`lint:infra`、相关测试全绿；spec 状态表同步 commit 证据。

---

## 6. 待确认决策（建议默认值）

| 决策 | 建议默认（未确认前按此设计） |
|---|---|
| 首个 UI 扩展试点 | `wb-evals` 先，随后 `notebook-notes` |
| 首批新增 MCP | `mail-calendar-mcp` 先，`browser-mcp` 次 |
| 包格式命名 | `.liri-pack`（tar.gz），manifest 内沿用 `workbench.manifest.json`；零代码用 `liri-pack.yaml` |
| 默认安装策略 | 核心/个人/编码版不预装 UI 扩展与领域 MCP；官方包在目录可见，点击后按需启用 |
| 签名策略 | 本地开发允许显式开关未签名；生产市场强制签名/发布者/审核 |
| 是否迁移 office/media 页面 | 先完成 SDK/包格式与 `wb-evals` 试点，再按页面耦合度分批迁移；不在第一阶段混做 |
| 主题/热键/Composer 权限 | 归入 `workbench.ui`/新增 `composer`/`storage` capability，安装时展示并单独授权；能力变更需重批 |

---

## 7. Review Focus（实施时最容易出问题的地方）

1. **iframe 状态与焦点**：切换工作台页面时 iframe 销毁导致用户输入丢失；主题/热键透传不能吞掉审批确认键。
2. **插件上下文投递**：`composer.attachContext` 只能追加可见上下文，不能自动发送或把未授权文件读入模型上下文。
3. **卸载竞态**：UI 卸载与在飞 RPC/MCP 工具调用并发，必须拒绝新调用、drain/超时、再清理；重装不得重复注册。
4. **路径与托管**：静态 UI 资源与作用域存储的路径 canonicalize/符号链接/Windows 大小写/中文文件名。
5. **版本/权限升级**：旧 manifest 在新增 capability 词汇后不能被误判通过；权限变更必须重新批准并审计。
6. **双平面混淆**：不要把纯 UI 页面强行包成 MCP，也不要把需要宿主审批/DB/调度的模块错误外包。

---

## 8. 执行记录（每任务收口更新）

| 任务 | 状态 | 证据 / 备注 |
|---|---|---|
| W0 处置台账 | ✅ 已落地 | `8f5df205e`：`.trae/architecture/workbench-module-disposition.json` + `client/src/config/__tests__/workbenchDisposition.test.ts`（3 pass） |
| W1 HostBridge 体验桥梁 | ✅ 已落地 | `03b035f48`：`theme.get` / `hotkey.register` / `composer.attachContext` / `storage.*` / `artifact.openInExtension` / `notification.show` + capability 扩展 + `app/tests/extension/hostBridgeV2.test.ts` |
| W2 `.liri-pack` 与作用域存储 | ✅ 已落地 | `df31550f5`：`@openliri/workbench-pack`（布局校验/摘要/`liri-pack.yaml` 解析）、`ExtensionStorage`（路径隔离/purge）、`ExtensionMarketplace.installPack` + `app/tests/extension/workbenchPack.test.ts`（7 pass） |
| W3 wb-evals 官方 UI 扩展试点 | ✅ 已落地 | `4cfc3afdc`：`extensions/wb-evals/{workbench.manifest.json,ui/index.html}` + `app/tests/extension/wbEvalsExtensionPilot.test.ts`（3 pass；保留内置入口回退，默认切换待灰度） |
| W4 mail-calendar-mcp | ✅ 已落地 | `3716bcd9a`：`packages/mail-calendar-mcp/`（tools/resources/prompts/stdio server）、`app/src/tools/packs/mailCalendarMcpBridge.ts`（MCP 优先→内置 fallback）+ `app/tests/mcp/mailCalendarMcpPack.test.ts`；`1a27f23cf`：`LIRI_MAIL_CALENDAR_MCP_INPROCESS=true` 时进程内启动 MCP server 并注入宿主 `EmailTool`/`CalendarTool` 适配器（宿主本地配置/凭据），未启用时保持 fallback |
| W5 Office/Media/Voice UI 扩展化 | ✅ 已落地（官方 UI 包承载实际工作流，旧内置页保留回退） | `0e8dc17b7`：`wb-tts`/`wb-image` 官方 UI 包 + `OfficialPackCatalog`；`0f5cf670e`：`wb-office`/`wb-media`/`wb-voice` 过渡 iframe 壳；`c7689fb73`：`officialPacks.ts` + `OfficialPacksPanel`（未安装引导卡片）+ `navRegistry` 按 `VITE_DROP_OFFICE`/`VITE_DROP_MEDIA` 隐藏领域入口（默认不变）+ client 测试 31 pass；`7ec7f0676`：`officialPacksPanel.test.tsx` 组件交互测试（2 pass）；`cfea50306`：`ExtensionInstallService`；`b054bee62`：HTTP 扩展管理路由（`GET /v1/extensions/official`、`/diagnostics`；`POST .../install|approve|enable|uninstall`）+ CoreAPI admin 门面 + admin 写/诊断读门禁 + 前端 `OfficialPacksPanel` 安装并启用按钮端到端接线 + `extensionRoutes.test.ts`（2 pass）；`bc5f6bda1`：`WorkbenchExtensionHost.disable` + `POST .../disable` + `InstalledExtensionsPanel` 启用/禁用/卸载端到端接线 + `installedExtensionsPanel.test.tsx`（1 pass）；`67236fc36`：卸载时“同时清理扩展数据”勾选并透传 `purgeData` 到卸载 API；`8102b5dd5`：`ExtensionDiagnosticsPanel` 接入 `/v1/extensions/diagnostics` 只读快照并在工作台目录展示扩展状态/授权/MCP/审计摘要 + `extensionDiagnosticsPanel.test.tsx`（2 pass）；`00a52289f`：`ExtensionFeedback`（结构化 JSON 脱敏密钥/凭据/home 路径 + 事件截断/诊断快照）+ `extensionFeedback.test.ts`（2 pass）；`a3de17a24`：`POST /v1/extensions/feedback/preview`（admin 门面返回脱敏反馈包）+ 路由测试；`36883005b`：`ExtensionFeedbackPreviewPanel` 接入反馈预览 API（备注/预览/错误提示、不自动上传）+ `extensionFeedbackPreviewPanel.test.tsx`（1 pass）；`4fa16289f`：反馈预览支持 `sessionId`；`812982e66`：已安装扩展页面 `/extensions/:extensionId` + `/v1/app/info` 扩展 manifest 快照 + 官方 UI 静态资源托管 + “打开”入口；`2b98390a2`：`useInitApp` 将已启用扩展 manifest 投影为动态导航条目（分组槽位校验/禁用或卸载清理）+ `installedExtensionNav.test.ts`（2 pass）；`cb2711e2a`：扩展 manifest `moduleId` 注册/清理到根 store 模块门控集合；`9be7ba8af`：安装/启停/卸载扩展后立即刷新并同步列表/动态导航/模块门控；`47ca7d258`：启用官方扩展时隐藏对应旧内置导航条目，禁用即恢复；`abe748963`：wb-tts/wb-image 静态 UI 通过 HostBridge `callTool` 触发工具；`1de68770e`：宿主侧 HostBridge 处理器（listTools/callTool/theme.get）；`c174944f6`（类型修正 `11b95923f`）：扩展作用域存储 HTTP 路由 + HostBridge storage 方法；`10da90481`：HostBridge `notification.show/hotkey.register/composer.attachContext`；`f84661987`：`useExtensionHostEvents` 接入 App（通知/composer/热键事件）；`a0dbbf616`：扩展热键 accelerator 解析与精确修饰键匹配；`3577be0ce`：反馈预览结果支持“复制 JSON / 下载 JSON”；`7455c078b`：HostBridge `artifact.openInExtension` 参数/扩展身份校验与宿主事件转发 + `hostBridgeHost.test.ts`（5 pass）；`6776ab471`：`useExtensionHostEvents` 监听 `liri:extension-open-artifact` 并导航到目标扩展页；`d85120833`：导航携带 `artifactId/path` 查询参数并在 `ExtensionPage` 展示待打开产物上下文 + `extensionPage.test.tsx`；`1df75658d`（补投递 `f6f46ebea`）：iframe `onLoad` 后经 HostBridge event 投递 `artifact.open` 上下文 + `wb-image` 页展示；`9cc03880f`：`ExtensionFeedbackInbox` + `POST /v1/extensions/feedback/save`；`0cc9eb2fe`：`ExtensionFeedbackPreviewPanel` 增加“保存到本机反馈箱”按钮；`e2f34cc8b`：`GET /v1/extensions/feedback` 列表与 `GET /v1/extensions/feedback/:id` 读取纳入 admin 读门禁；`402411541`：`ExtensionFeedbackInboxPanel` 列表/回放面板接入工作台 + 组件测试；`3c71e730d`：反馈回放条目支持复制/下载 JSON（仅本机）+ 测试；`6c4a85e45`：收件箱列表刷新按钮；`e2eec2efa`：反馈收件箱删除 API/按钮 + 测试；`a43e4be6a`：收件箱列表解析并展示事件数与备注摘要 + 测试；`822c5b03c`：wb-office/wb-media/wb-voice 过渡壳增加 HostBridge 通用工具调用控制台；`cfa0a0ec6`：全部官方 UI 包处理 `liri-host-bridge-event` 的 `artifact.open` 并展示产物上下文 + 包测试；`e2eec2efa`：反馈收件箱删除 API/按钮 + 测试；`a4fc97320`：HostBridge 宿主处理器按扩展 capabilities fail-closed 校验方法所需能力 + `ExtensionPage` 注入 capabilities + 测试；`64b9187e8`：热键触发事件投递 `hotkey.trigger` 到 iframe + `hotkeyEvent.test.ts`；`e6d881031`：全部官方 UI 包展示 `hotkey.trigger` 事件；`6d279d044`：扩展列表刷新派发 `liri:extensions-updated`，`ExtensionPage` 在卸载/禁用后卸载 iframe 并展示错误 + 测试；`953d8f8c4`：卸载/禁用前向 iframe 投递 `extension.close` 事件且全部官方 UI 清空输出 + 包测试；`c06775d33`：官方 UI 包已迁移实际工作流（wb-tts/wb-image/wb-office/wb-media/wb-voice：表单化工具调用、产物上下文预填、结果/错误态与本地 IPC 桥）；`c4e7edddb`：迁移 UI 增加“插入到对话上下文”并经 HostBridge `composer.attachContext` 注入 composer + 包测试；`fc9b4bf2f`：扩展页展示能力/权限摘要，卸载/更新/回滚前增加确认；旧内置页保留回退；高级画布/内置 AI 面板等复杂交互可按需继续深化 |
| W6 分发与开发者工具 | ✅ 已落地（本地反馈/诊断/签名/来源安装/更新回滚；外部上报默认关闭） | `0e8dc17b7`：`parsePackSource` + `readPackDirectory` + `installPackFromDirectory`；`cbe6acda9`：`buildExtensionScaffold` + `create:extension` CLI；`dfe4b1df0`：`WorkbenchExtensionHost.getDiagnostics`、marketplace `verifySignature` 回调、`installPackFromSource`（local/github 注入加载器）+ `extensionDiagnosticsSource.test.ts`；`1d8711dd9`：`GithubPackFetcher`（安全 git clone 适配器、可注入 runner、临时目录清理）+ `githubPackFetcher.test.ts`（3 pass）；`5283b3665`：`ManifestSignatureVerifier`（Ed25519 规范字节验签、PEM/base64 公钥、fail-closed）+ `manifestSignatureVerifier.test.ts`（2 pass）；`55933ef4c`：`canonicalizeWorkbenchManifestForSignature`（剥离签名值）+ marketplace `publisherPublicKeys` 自动验签 + `signatureMarketplaceIntegration.test.ts`（1 pass）；诊断/反馈 UI 已落地：`8102b5dd5`（诊断面板）+ `6c47bc4b5`（复制/下载诊断 JSON）+ `3c8324527`（展示 marketplace 审计摘要）+ `203e9261f`（扩展状态变更后刷新诊断）、`00a52289f`/`a3de17a24`/`36883005b`/`4fa16289f`/`3577be0ce`（脱敏反馈构建/预览/会话轨迹/导出）；`9273dcd3e`：目录条目补充发布者/签名声明摘要 + `ExtensionSignatureReviewPanel` 签名审核面板 + 测试；`2ef58cfe0`：目录与来源检查面板展示官方/社区徽章；`95211ea8d`：目录实测官方包磁盘体积并在审核面板展示；`261d7997f`：官方包安装引导卡片接入实测包大小；`30bb6367a`：`LIRI_EXTENSION_PUBLISHER_KEYS` 环境变量解析并注入 marketplace Ed25519 验签 + `publisherKeyConfig.test.ts`；`69ccbf681`：扩展管理门面缓存单例，保留 marketplace 审计与回滚状态；`a33a7c9f7`：扩展诊断快照附带 marketplace 审计记录；`b07893347`：`POST /v1/extensions/official/:id/update|rollback`；`7cadf54fb`：`POST /v1/extensions/install-source`（local/GitHub 来源 + 安全拉取器）；`233baa328`：工作台自定义来源安装面板（来源输入→安装→授权→启用→刷新）+ 组件测试；`d14007a6f`：`POST /v1/extensions/inspect-source` 与安装面板“检查来源”预览；`782834824`：安装服务测试覆盖来源检查/更新/回滚；`1b6ec8270`：自定义来源必须先检查来源并勾选确认能力/权限后才能安装启用；`93d038837`：GitHub 来源默认关闭，需显式 `LIRI_ALLOW_GITHUB_PACKS=1` 开发开关，默认返回结构化错误 + 测试；`3b0d35dba`：已安装扩展面板接入更新/回滚按钮；`af3296387`：扩展操作失败 toast；`5b4488b9a`：扩展反馈可转为 `user_feedback` 学习候选（新增 BadcaseCategory、`POST /v1/extensions/feedback/:id/candidate`、收件箱面板按钮）；本地脱敏反馈收件箱、复制/下载与 `user_feedback` 学习候选回流已落地（外部上报默认关闭） |

