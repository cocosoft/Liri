# MCP 拆分收口、Liri 内核对标与 DSH 插件兼容方案

> **日期**：2026-12-31
> **状态**：📝 方案待评审（先落盘，不直接改代码）
> **范围**：工作台/office/media MCP 拆分收口，Liri 基础内核与 DSH（DeepSeek Harness）的差距，以及拆出仓库与 DSH 插件系统/MCP 宿主的匹配方式。
> **参照**：`E:\PY\Documents\CODES\REF\BA_REF\deepseek-harness-master`

---

## 一、拆分是否已经完全结束？

**结论：源码主体已拆出，但收口未彻底，当前只能算“功能拆分完成、工程收口未完成”。**

### 已确认完成

- 以下目录在 Liri 已无 tracked 源文件：
  - `packages/office-mcp`（0 tracked files）
  - `packages/media-mcp`（0 tracked files）
  - `packages/mail-calendar-mcp`（0 tracked files）
  - `packages/mcp-http`（0 tracked files）
- 独立仓库、vendor 依赖、契约快照、reusable gate、`v0.1.0`/`v0.1.1` release 已建立：
  - `openliri/liri-office-mcp`
  - `openliri/liri-media-mcp`
  - `openliri/liri-mcp-http`
  - `openliri/liri-mcp-contracts`
  - `openliri/liri-browser-mcp`
  - `openliri/liri-notebook-mcp`
  - `openliri/liri-evals-mcp`
- Liri 侧已有对应桥接/loader：
  - `browserMcpBridge.ts`（browser + browser_vision MCP 优先/fallback）
  - `notebookMcpBridge.ts`（4 个 lazy proxy 接入 `ToolManagerUtils`）
  - `evalsMcpBridge.ts`（4 只读 + 1 受控 run 接入 `ToolManagerUtils`）
  - `officeMcpBridge.ts` / `mediaMcpBridge.ts` / `mailCalendarMcpBridge.ts`（既有能力包桥接）
- 6 类契约门禁与本地 6 仓库测试/typecheck/smoke 均已通过。

### 仍未彻底收口的证据

| 残留 | 位置 | 影响 |
|---|---|---|
| 空目录仍存在 | `packages/office-mcp`、`packages/media-mcp`、`packages/mail-calendar-mcp`、`packages/mcp-http`（无文件但目录存在） | 误导后续开发者，构建/扫描可能误入 |
| 幽灵本地 fallback 路径 | `app/src/tools/packs/officeMcpBridge.ts:57`、`mediaMcpBridge.ts:75`、`mailCalendarMcpBridge.ts:90`、`browserMcpBridge.ts:50`、`notebookMcpBridge.ts:45`、`evalsMcpBridge.ts:38` 仍指向 `packages/<name>/src/server.ts` | 本地回退路径已不存在；未配置 command 且未安装包时解析失败 |
| 陈旧部署引用 | `deploy/mcp-http/Dockerfile:23` 仍执行 `packages/office-mcp/src/httpServer.ts` | Docker 构建/启动必然失败 |
| 陈旧模块清单 | `scripts/modules-to-layers.json:92-93` 仍登记 `office-mcp`/`media-mcp` 层 | 架构扫描/文档失真 |
| 陈旧棘轮基线 | `.trae/architecture/state-literal-baseline.json:1187` 仍记录 `packages/mcp-http/src/index.ts` | 基线漂移/假告警 |
| 文档笔误 | `docs/office-media-mcp/README.md:5` 出现字面量 `` `n `` 拼接 | 文档不可读 |
| Liri 未声明拆出包依赖 | `app/package.json` 未见 `@openliri/office-mcp`/`@openliri/media-mcp`/`@openliri/browser-mcp` 等实际安装依赖 | 默认 `LIRI_*_MCP_AUTOSTART=true` 无法从包解析；必须依赖人工 `COMMAND`/本地路径 |
| 版本与发布分散 | browser/evals 为 `v0.1.1`；office/media/notebook/mcp-http 仍 `v0.1.0`；无统一版本矩阵/自动升级 PR | 消费版本漂移，跨仓库同步靠人工 |

**收口定义（建议）**：空目录/幽灵引用/部署与扫描配置清理完成，所有桥接的解析顺序明确为「宿主配置 > 已声明依赖包 > 本地源码（仅开发显式开启）」，且每个拆出仓库在 Liri 有可复现的安装/测试路径。

---

## 二、Liri kernel 是否达到类似 DSH 的效果？

**结论：方向相近，但层级和完整度不同。Liri 的 kernel 是“干净的最小核心 + DI/SPI/事件/健康检查”；DSH 的 kernel 是“Cordis 服务上下文 + capability seams + 可组合插件包 + 可回放 session 日志”。Liri 目前只在 app 层实现了部分效果，尚未在 kernel 层形成 DSH 等价物。**

### 对照表

| 能力 | DSH | Liri 现状 | 差距 |
|---|---|---|---|
| 服务上下文/注入 | Cordis `ctx.<service>` + `inject` + `Service` 生命周期 | `packages/kernel` 的 `DIContainer`/`AutoWiringEngine`/SPI 端口；服务装配主要在 app/entry | 缺统一可组合的 `ctx` 服务面与插件级依赖注入/生命周期 |
| 插件注册可逆副作用 | `ctx.effect()` / `ctx.on()` 返回 disposer；卸载可预测回卷 | 插件 SDK 有 `onDispose`/`provide`，但宿主与 kernel 分离，核心服务无统一 effect 语义 | 缺 kernel 级可逆注册、按 scope 卸载、依赖失效挂起/恢复 |
| 事件模型 | 明确 dispatch 模式：emit/waterfall/parallel/serial/bail，类型化事件声明 | `EventBus`/`UiEventBus` + 自定义事件；未见统一 dispatch 模式契约 | 缺拦截/瀑布/串行等模式与生成式事件契约 |
| Capability seams | Service Definition + Provider + Consumer；`ctx.tools`/`ctx.shell`/`ctx.llm`/`ctx.mcpManager` 等大量 seam | kernel SPI 15 个窄端口；业务能力多在 app/service 层 | 缺成体系的 capability seam 设计/可替换 provider 图 |
| 作用域/隔离 | per-Agent/scope 注册与可见性；`Scope` 基础原语 | kernel 有 principal/requestScope；工具/插件注册缺 per-agent 隔离面 | 缺 scoped registry 与 per-agent capability set |
| Session 事实源 | append-only SessionEvent log；“model-visible means logged”；projection seam；resume/fork/telemetry 统一派生 | session/chat 主要在 app/query，未见 kernel 级统一日志/projection 契约 | 缺可回放日志、投影 seam、分叉/恢复一致性 |
| 模型适配 | `ctx.llm` adapter seam | app 层模型路由/Provider/DB | 缺 kernel seam 与插件替换模型的统一方式 |
| 插件包格式 | `@deepseek-ai/dsh-*` 包 + Cordis plugin/Service + locale meta + profile bundle + `cordis.patch.yml` + 版本兼容/豁免 + HMR | `plugin-sdk`/`PluginHost` 支持 `plugin.yaml`/`plugin.json`/`package.json#pyapp`、`inject/provide/onDispose`、子进程宿主、市场 | manifest/组合/补丁/HMR/兼容性模型与 DSH 不互通 |
| 内部运行结构 | 核心拆为 session/tools/agent/agent-loop/llm/system-prompt 等包，事件与扩展点有目录化文档 | kernel 很薄；agent loop/tools/session 在 app/service 包 | 需分层重构，不能只补接口 |
| 远端/类型协议 | `typert` 生成式 Remote/Gateway/API catalog | HTTP/WS + 手写类型/路由 | 缺生成式类型远程调用与契约目录 |
| 执行世界 | fs/subprocess/shell/terminal 共享 execution world，可整体换远程 sandbox | sandbox/governance 在 app/infra 层 | 缺统一执行世界 provider seam |

### 建议的 kernel 演进路线（不作为本轮立即实施项）

- **K0（低风险）**：在 kernel 增加 `ServiceContext`/`ServiceDefinition` 最小契约：service key、inject、effect/disposer、typed event dispatch 模式；用适配器桥接现有 `DIContainer`/`EventBus`/SPI，保持零 I/O。
- **K1（架构）**：把 `tools`/`session`/`llm`/`agent` 的**定义**（接口+事件）收敛到 kernel seam，实现继续留 app/service；增加 per-agent scope 注册。
- **K2（组合）**：定义 Liri plugin bundle/profile/patch 格式（可参考 DSH 的 bundle/patch/HMR/兼容性模型），使插件可安装、启停、热重载并有版本 gate。
- **K3（决策点）**：评估直接 vendoring/采用 Cordis vs 自建兼容子集；在 K0 小范围 spike 后决定，避免一次性大迁移。
- 非目标：先把整个 Liri 改成 DSH 应用；应先完成 MCP 兼容和 K0 服务上下文验证。

---

## 三、拆出的 MCP 仓库怎么匹配 DSH？

### 1. 当前已经具备的匹配层：标准 MCP 协议

DSH 是 MCP Host：

- 通过 `@deepseek-ai/dsh-mcp-client` 每个 server 配置一条 Cordis 项（stdio / Streamable HTTP）；
- DSH 官方 SDK 负责协议协商、工具发现、tool-list 更新、取消、权限检查、结果记录；
- DSH 支持 MCP tools、resources、server instructions；**不支持 MCP prompts**（见 DSH `docs/subsystems/mcp.md` 的 Limits）；
- Web/Desktop profile 挂载 `mcp-manager`，提供设置页的 server fleet 管理、状态、重启、probe、OAuth 账号等。

因此当前 7 个仓库的 MCP Server **无需改写即可作为外部 MCP server 接入 DSH**（stdio/HTTP 均可），但要注意：

1. 工具名在 DSH 中会带配置的 `serverName` 命名空间；
2. `prompts` 不会自动暴露给 DSH 模型；我们的 `browser-task`/`notebook-workflow` 等 prompt 只对其他宿主有效；
3. 资源/instructions 可被 DSH 读取，需保持现有 `*://capabilities` 与 instructions 契约；
4. DSH 的权限/审批/凭据由 DSH 宿主拥有；我们的 MCP Server 必须继续保持无内置凭据、无 DB 直连、workspace 限界。

### 2. 尚未具备的匹配层：DSH 插件包格式

DSH 的“插件”不是任意 MCP server，而是 Cordis package：

- `package.json` 必有 `@deepseek-ai/cordis`（peer + dev）、`main: lib/index.js`、`types: lib/types/index.d.ts`、`exports`、`files`、`private` 等约束；
- 源码导出 Cordis plugin/Service（`name`/`inject`/`apply`/`Config` 或 Service 子类）；
- `locale/*.json` 提供 `meta.title/description/detail`；bundle 通过 `dsh.profile.bundles` 选择和 `cordis.patch.yml` 组合；
- 安装/启停走 `dsh-plugin-manager`（pnpm、profile manifest、锁、build script 审批、版本兼容/豁免、HMR）；
- Host/Client 两半通过 `dsh.client`、客户端 runner 等处理。

**结论**：现有 `liri-*-mcp` 仓库是**协议兼容标准 MCP 服务器**，不是**DSH 插件包**；不应把每个 MCP 仓库强行改造成 Cordis 包（重复构建/生命周期/宿主耦合），推荐增加独立的 DSH 适配插件包。

### 3. 推荐架构

```text
liri-*-mcp（标准 MCP Server，保持 host-neutral）
        ↑ stdio / Streamable HTTP
        │
liri-dsh-plugin（新的 DSH Cordis bundle 适配层）
  - Cordis plugin: inject mcpClientHost / mcpManager
  - Config: 启用的 MCP 仓库、workspace root、env、审批/权限映射
  - 通过 ctx.mcpClientHost.mount/resolve/probe 挂载服务器
  - locale/zh/en + meta.detail + profile bundle patch + 兼容性声明
        ↑
DSH mcp-client / mcp-manager / tools / resources
```

- 新仓库建议：`openliri/liri-dsh-plugin`（或 `liri-dsh-mcp-bridge`），一个 bundle 适配全部 MCP 仓库；避免 7 个 Cordis 包重复实现生命周期。
- 每个 MCP 仓库只需提供：
  - 稳定 MCP 协议入口与契约（已有）；
  - 可选 `liri-mcp.json` 描述运行方式/默认 env/工具分类（由适配层读取，或者直接用 `liri-mcp-contracts` 快照）；
  - 不提交 Cordis 依赖；不依赖 DSH 内部代码。
- 适配插件职责：
  - 读取/校验 `liri-mcp-contracts` 工具契约或 server manifest；
  - 把配置转换为 DSH `mcpClientHost.validate/mount`（或 `mcp-client` 配置行）；
  - 将 Liri 的安全默认值映射为 DSH 配置：workspaceRoot、env 白名单、approval/permission、超时；
  - 处理 DSH 不支持 prompts 的降级说明；resources/instructions 保持透传；
  - 提供 `probe`/健康状态与诊断，不绕过 DSH 工具权限管线。

### 4. 仓库匹配矩阵

| 仓库 | MCP 协议入口 | DSH 直接接入 | DSH 适配层行为 |
|---|---|---|---|
| `liri-office-mcp` | stdio/HTTP | 可配置为外部 server | 挂载 office/mail-calendar server；默认 workspace/env；工具风险映射 |
| `liri-media-mcp` | stdio/HTTP（image/video/audio domain） | 可配置为 3 个子域 server | 按 domain 分别挂载；媒体输入输出/附件边界 |
| `liri-mcp-http` | 共享 HTTP 传输包 | 不需直接作为 server | 适配层验收 HTTP 入口/鉴权/healthz |
| `liri-browser-mcp` | stdio/HTTP | 可配置为外部 server | workspace/artifacts/policy env 映射；提醒 profile/download/upload 不支持 |
| `liri-notebook-mcp` | stdio/HTTP | 可配置为外部 server | workspace 根映射；只读/写入风险分类 |
| `liri-evals-mcp` | stdio/HTTP | 可配置为外部 server | `EVALS_MCP_ALLOW_RUN` 映射 DSH 审批；不给 server 凭据 |
| `liri-mcp-contracts` | 契约/门禁 | 作为适配层输入 | 适配层按契约版本做兼容检查 |

### 5. 兼容 DSH 插件系统的阶段任务

- **C0 拆分收口清理（P0）**
  - 删除 4 个空目录、修复 `deploy/mcp-http/Dockerfile`、`scripts/modules-to-layers.json`、state-literal baseline、文档笔误；
  - 统一 `resolveMcpServerEntry`：移除指向不存在 `packages/*` 的幽灵 fallback，改为宿主配置 > 已安装包 > 显式开发路径；
  - 明确 Liri 对拆出仓库的依赖/安装方式（npm 包或 vendor tarball），所有 `LIRI_*_MCP_AUTOSTART` 默认可解析；
  - 补一条「拆出收口」lint/测试，防止 `packages/*-mcp` 再被引用。
- **C1 版本/发布矩阵（P1）**
  - 统一各仓库版本策略（建议下一轮统一 `0.2.0` 或至少记录矩阵）；
  - 在 Liri 增加依赖版本/契约版本校验；跨仓库 workflow 增加发布资产/版本一致性检查。
- **C2 DSH MCP Host 兼容验收（P1）**
  - 用 DSH `mcp-client` 实际配置每个 server 做协议冒烟（stdio+HTTP）：
    - tools/list、tools/call、resources/list/read、instructions、取消/超时；
    - 验证 tool 命名 serverName 前缀、错误结构、结果文本投影；
  - 记录 DSH 不支持 prompts 的兼容说明；对每个工具补齐 MCP 协议能力声明。
- **C3 DSH Cordis 适配 bundle（P1/P2）**
  - 新建 `openliri/liri-dsh-plugin`，按 DSH `adding-a-package` 规范：
    - Cordis plugin `name`/`inject`/`Config`，使用 `ctx.mcpClientHost`/`ctx.mcpManager`；
    - `package.json` peer/dev Cordis、lib 构建、locale meta/detail、`dsh.profile.bundles`/`cordis.patch.yml`、兼容性声明；
    - 每个 MCP 仓库的默认配置、env/workspace 映射、审批映射测试；
    - DSH 安装/启停/禁用/HMR/版本不兼容拒绝与豁免测试。
- **C4 Liri kernel 对标（独立 spec，P2+）**
  - K0 ServiceContext/effects/typed events；K1 capability seams/session log/projection；K2 plugin bundle/profile/HMR；K3 Cordis adoption spike。
  - 不与 C0-C3 混做，避免一次变更过大。

---

## 四、会话复盘（`session_myay243za3d8441186`）补充发现

> 复盘来源：`~/.pyapp/data/checkpoints/checkpoint-session_myay243za3d8441186-*.json`（完整 450 消息检查点）与当前仓库复核。会话当时因 Windows 沙箱 helper 缺失/worktree Low integrity 无法跑命令，部分结论为静态推断；本方案按**当前复核结果**标注修正。

### 对原结论的修正/补充

1. **typecheck 漏检范围当前为 19 个包**（会话当时为 22 个，其中 3 个已随 `office-mcp/media-mcp/mail-calendar-mcp` 迁出主仓）：
   - 当前 `packages/*` 中 29 个包使用 `covered by app/tsconfig.json` 占位脚本；
   - `app/tsconfig.json` include 覆盖 28 个包；**19 个占位包不在 include**：`notebook, office-calendar, office-doc, office-mail, tool-agent, tool-browser, tool-code, tool-desktop, tool-mcp, tool-media, tool-office, tool-runtime, tool-session, tool-task, tool-web, tool-workspace, workbench-ext-evals, workbench-pack, workbench-sdk`。
   - 根因仍是 `a889a4eda` 过度使用占位脚本；这是本次会话发现中优先级最高、修复成本最低的问题。
2. **独立仓 typecheck 的 `any` 打穿**：`liri-office-mcp/tsconfig.typecheck.json` 将 `@openliri/tool-office/*`、`@openliri/tool-media/*`、`@openliri/office/*` 映射到 `types/any-module.d.ts`；当前复核确认 media/browser 仓也有相同 any-module 映射，browser 另有手写 `browser-tool.d.ts` stub。
   - 与 typecheck 占位问题合并看：**主仓漏检 + 独立仓 any 打穿 = CI 绿色不代表跨仓接口语义正确**。
3. **vendor/shared 漂移门禁缺失**：会话抽样发现 `shared-*` 当时 hash 一致，但无自动校验；`vendor/manifest.json` 仅记录 hash，gate 未校验。当前各仓库 vendor 数量复核：office 17、browser 18、media 17 个 tgz（会话早期为 18/19，后续变更减少）；office/browser/media 仍是宿主快照依赖，notebook/evals 已收敛到 `mcp-http` 轻依赖。
4. **`mcp-deps-bundle.yml` 覆盖不足**：触发 `push.paths` 仅 6 条，未覆盖 bundle 中 kernel/service/sandbox/mcp/tool-web/tool-runtime/knowledge/notebook/office-doc/tool-base 等成员；发布只上传到 `openliri/liri-office-mcp`，其他仓靠人工同步。
5. **主仓收口残留**：会话列出的幽灵 fallback、死 eslint configs、`modules-to-layers`、state-literal baseline、部署 Dockerfile、README 换行损坏，当前复核仍全部存在；空目录当前仅剩 `node_modules` 壳。
6. **Liri 默认 autostart 仍不可解析**：`app/package.json` 无 `@openliri/*-mcp` 依赖，6 个 bridge 仍回退到已删除的 `packages/*` 路径；`resolveMcpServerEntry` 在默认配置下返回 `null`。
7. **Windows 沙箱运行时缺陷**：会话中 bash/powershell 因 `win-sandbox-run.exe` 缺失 + worktree 目录 Low integrity label 被 fail-closed 拒绝，连续失败触发 circuit breaker，导致 PDCA 输出文件缺失；这是工具链/环境可恢复性问题，不是 MCP 拆分本身逻辑问题。
8. **未完成验证项**：会话未能在当时实跑 7 仓 typecheck/test/smoke、Actions 运行结果、vendor hash 全量比对；本轮已在本地用 `bun` 运行过 6 仓矩阵与契约门禁（见前文），但 GitHub Actions 实际运行、全量 shared hash 校验仍待补。

### 已提交 Issue 清单

| Issue | 仓库 | 对应发现 |
|---|---|---|
| [#2756](https://github.com/cocosoft/Liri/issues/2756) | `cocosoft/Liri` | 29 占位 typecheck / 19 包不在 include |
| [#2757](https://github.com/cocosoft/Liri/issues/2757) | `cocosoft/Liri` | 默认 AUTOSTART 幽灵 fallback + 未声明拆出包依赖 |
| [#2758](https://github.com/cocosoft/Liri/issues/2758) | `cocosoft/Liri` | 空目录/部署/eslint/layer/docs 收口残留 |
| [#2759](https://github.com/cocosoft/Liri/issues/2759) | `cocosoft/Liri` | 依赖 bundle 触发路径/发布目标不完整 + shared 副本无 hash 门禁 |
| [#2760](https://github.com/cocosoft/Liri/issues/2760) | `cocosoft/Liri` | Windows 沙箱 helper 缺失 + worktree Low integrity fail-closed |
| [#1](https://github.com/openliri/liri-office-mcp/issues/1) | `openliri/liri-office-mcp` | typecheck `any-module` 打穿宿主类型 |
| [#1](https://github.com/openliri/liri-mcp-contracts/issues/1) | `openliri/liri-mcp-contracts` | shared-* 副本与 vendor manifest hash 漂移门禁 |

> 更新建议：将 #2756 纳入 C0/C1 优先级；#2757/#2758 纳入 C0；#2759/#contracts#1 纳入 C1；#2760 作为独立 sandbox 修复任务；#office#1 纳入 C2 前的独立仓 typecheck 修复。

## 五、决策固化（2026-12-31，按建议确定）

1. **执行顺序**：先完成 C0/C1 收口与门禁，再进入 C2/C3；C4 kernel 单独排期。
2. **DSH 兼容架构**：MCP 仓库保持标准 MCP Server；DSH 侧采用独立 Cordis 适配 bundle `openliri/liri-dsh-plugin`，不把每个 MCP 仓库改造成 Cordis 包。
3. **Liri kernel 演进**：先做 K0 ServiceContext/effects/typed events、K1 capability seams/session log/projection，再在 K0 spike 后决定是否引入 Cordis；不做一次性全量替换。
4. **发布渠道**：DSH 适配 bundle 首期沿用 GitHub Release tarball + 仓库内 `vendor`/契约快照；npm publish 作为后续增强，避免当前无 `.npmrc`/发布凭据阻塞。
5. **契约扩展**：`liri-mcp-contracts` 先承担工具契约 + vendor/ shared hash 校验；DSH 适配层可先读取各仓库 server 入口/env 文档 + 契约；可选 `runtime` 元数据作为后续增强，不阻塞首期。
6. **C0 执行状态**：
   - #2756：19 个占位 `typecheck` 包已恢复真实 `tsc`，并新增 `scripts/check-typecheck-coverage.ts` 门禁；
   - #2757：已移除指向已删除 `packages/*` 的隐式 fallback，改为「已安装包 > 显式 `LIRI_MCP_DEV_ROOT` 开发根」；删除空目录；
   - #2758：空目录、死 eslint config/import、`deploy/mcp-http`、`modules-to-layers`/baseline 旧路径、README 损坏已清理；
   - #2759：`mcp-deps-bundle.yml` 触发范围扩到 `packages/**`/`shared/**`，发布扩展到 5 个 MCP release；contracts 新增 shared-file hash 校验（40 个文件全匹配）与 canonical `vendor-bundle.sha256.json` 漂移校验；6 类 gate 通过；自动 PR/vendor refresh 仍为后续增强。
   - 已补：`openliri/liri-office-mcp#1` 已改为 typed `host-tools.d.ts` 边界（提交 `e9f16d7`）；`liri-media-mcp` 同步去除 `any-module`（提交 `c4e5cd2`）；`liri-browser-mcp` 保留 typed stub。
   - C3 启动：已创建 `openliri/liri-dsh-plugin`（提交 `99e47e8`），实现 `openliri-mcp` Cordis 插件（`inject: ['mcpManager']`、`ctx.mcpManager.register`、stdio/streamable-http 配置校验、local preset、dispose/rollback、locale/docs/patch），本地 bun test 4 pass；已补 build 脚本并生成 `lib/index.js` + `lib/types/index.d.ts`、CI 构建验证（提交 `7ec1555`）；已用真实 `@deepseek-ai/cordis@4.3.0` + `@deepseek-ai/dsh-mcp-manager@0.3.0-rc.5` 验证 Cordis host 加载/dispose/inject-wait，并用真实 dsh-mcp-manager 挂载真实 stdio MCP fixture server：工具以 `mcp__fixture__ping` 注册、status connected/toolCount=1，卸载后工具清理（7 pass）；真实 DSH `dsh plugin` CLI 安装/完整 profile bundle patch 仍待验证。
   - C4 启动：kernel 新增 K0 `serviceContext`（ServiceKey、父子服务解析、effect LIFO、inject 插件挂载/回滚、emit/parallel/serial/bail/waterfall），单测 3 pass；K1 新增 `capabilitySeam`（defineCapability/ScopedRegistry/EventLog + fold 投影）单测 3 pass；K2-0 新增 `seamContracts`（ToolSeam/LlmSeam/AgentSeam/SessionSeam + capability keys）单测 2 pass、ToolSeam provider 适配器 3 pass、InMemorySessionSeam 1 pass；尚未替换现有 DI/EventBus/session，仅提供可迁移原语。
   - 复核修正：现有 kernel `EventBus` 已有 `publish`/`publishAndWait`/`waterfall`（含 priority/failClosed/timeout 语义）；对标 DSH 时缺口更准确地集中在：`inject` 插件依赖与可逆 effect、作用域服务继承、`serial`/`bail` 等其余 dispatch 语义、scoped provider/capability seam、可回放 session log/projection（现有 EventBus 明确不提供 durable）。`ServiceContext`/`EventLog` 为后续 seam 迁移提供补充原语，不与现有 EventBus 冲突。\n   - 仍待：#2760 Windows 沙箱 helper/Low integrity（环境侧）、真实 DSH 适配 bundle 安装验证（C3 后续）与远端 Actions 实跑。

## 六、原建议决策（历史记录）

1. **收口优先**：先做 C0/C1，确认 Liri 不再依赖幽灵本地路径、发布/版本可追踪；
2. **DSH 兼容采用“MCP 协议 + 独立适配 bundle”**，不改造每个 MCP Server 为 Cordis 包；
3. **Liri kernel 不直接全量替换**：先 K0/K1 抽象，再决定是否引入 Cordis；避免双轨长期并存；
4. DSH 适配 bundle 的仓库名、发布渠道（GitHub Release tarball 还是 npm 包）需要确认；
5. `liri-mcp-contracts` 是否扩展 `runtime` 元数据（启动命令/env/安全级别）供 DSH 适配层消费，需要确认。

---

## 七、验收与回滚

- C0：空目录/残留引用清零；`bun run typecheck:baseline`、`lint:package-graph`、相关测试通过；所有 autostart 路径可解析。
- C1：Liri 安装后 `resolveMcpServerEntry` 命中；6 仓库跨仓库 workflow 全绿。
- C2：DSH 真实 MCP host 冒烟通过（stdio+HTTP，至少每类 server 一个代表）；记录 prompts 不支持项。
- C3：DSH plugin manager 可列出/启用/禁用适配 bundle；插件挂载后 tools/resources 可见；卸载清理无残留；版本不兼容给出 DSH 标准错误。
- C4：独立设计评审后再拆任务，不改动本文件的 C0-C3 验收。
- 回滚：每个仓库/适配层独立开关；Liri 保留内置 fallback；DSH 适配 bundle 可禁用；不删除历史 release/tag。







