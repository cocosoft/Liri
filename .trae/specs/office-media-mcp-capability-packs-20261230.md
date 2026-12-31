# 办公/媒体能力 MCP 化与可选能力包方案

> **状态**：✅ 已执行（R1 评审修订；T0–T10 已落地，最终门禁全绿）
> **日期**：2026-12-30（R1 评审修订：2026-12-30）
> **修订**：R1 补充 §1.3 执行状态总表、§3.5 状态机/生命周期、§3.6 fallback 矩阵、§3.3/§3.4 跨宿主协议契约、§5 接口口径、§10 扩展安全/本地化补强、§11 T7 现状同步、§14 量化验收与测试矩阵（变更记录见 §15）
> **范围**：`packages/office`、`packages/tool-office`、`packages/tool-media`、`packages/skills`、`app/src/modules/doc`、`app/src/modules/tools/media`、`app/src/tools/factories/builtinToolRegistry.ts`、`app/src/bootstrap/generatedLazyLoaders.ts`、`client/src/config/navRegistry.ts`、`client/src/config/builtinModules.ts`、`packages/plugins`、MCP 桥接与工具披露/能力包配置
> **目标**：把 office/媒体从「始终内置、静态 import、随主包一起安装」改为「可选能力包 + 独立 MCP Server / 薄宿主适配」，保持现有工具契约与安全边界，并让同一组能力可被 DSH 等通用 MCP 宿主复用。

---

## 1. 目标与非目标

### 1.1 目标

1. **默认安装/启动不加载 office、媒体、邮件、日历重依赖**：核心包只保留 file/bash/grep/glob/web/agent/todo/skill/tool_search 等基础能力；office/媒体作为可选能力包，按安装/启用/使用时加载。
2. **执行能力 MCP 优先**：`office-mcp`、`media-mcp`、`mail-calendar-mcp` 作为 host-neutral 的 MCP Server；宿主（Liri）保留权限、审批、沙箱、artifact 桥接和 `tool_search`。
3. **Skill 只做指引**：现有 `office-*` / `doc-workflow` 等 prompt skill 保留为流程指南；不再试图用 prompt skill 承载可执行工具；清理 `allowedTools`/`limits` 的虚假承诺。
4. **跨宿主复用**：MCP Server + 标准 `SKILL.md`/说明文档构成可跨 Liri/DSH 等宿主复用的能力单元；宿主专属 UI/审批/工作流用薄适配层实现。
5. **可度量、可回滚**：安装包体积、npm 依赖、启动加载模块、模型工具 schema token、外部进程生命周期都有门禁和指标。

### 1.2 非目标

- 不把 `office:edit`、`doc_generate`、`image_generate`、`video`、`tts` 等改为 prompt skill；
- 不推翻当前 `ToolRegistry` / 权限 / 审计 / 审批架构；
- 不要求一次性删除所有内置 office/media fallback；先拆依赖与加载路径，再外置；
- 不把 MCP Server 当成完整插件协议：UI、设置页、审批卡、artifact 渲染、hook 仍属宿主层。

### 1.3 执行状态总表（截至 2026-12-30 同步；每次任务收口更新）

| 任务 | 状态 | 证据 / 备注 |
|---|---|---|
| T0 基线与门禁 | ✅ 已落地 | `49f6b87bc`、`5ee6f30f7`：`officeMediaPackBoundary.test.ts`、`measure-domain-pack-size.ts`、`.trae/architecture/office-media-pack-baseline.json`、`office-media-pack-trim-baseline.json` |
| T1 拆依赖边界与静态 import | ✅ 已落地 | `d69ab9fc7` + #2665 `50c3c49e6`：domainFacade/domainToolModule/动态加载；office doc/mail/calendar 拆出独立子包，tool-office 去 mail/calendar 重依赖 |
| T2 能力包生命周期与动态注册 | ✅ 已落地 | `f0997ed52`：`app/src/tools/packs/{types,CapabilityPackRegistry,officePacks,mediaPacks}.ts`、`app/tests/tools/capabilityPackLifecycle.test.ts`；`755accbc2`：pack 执行结果 metadata 统一标记 `backend`/`degradedReason` + 测试；`bf8acc488`：`installed`/`enabled` 状态跨重启持久化到 `capability-packs/state.json` + 测试 |
| T3 Office MCP | ✅ 已落地 | `5c8b46345`：`packages/office-mcp/` + `officeMcpBridge` + `app/tests/mcp/officeMcpPack.test.ts`；`ab1bf57f7`：office-mcp 补齐 `doc_inspect`/`media_pdf_extract` 与 pack 工具清单 parity（含 `filePath`/`input` 工作区路径校验） |
| T4 媒体分 pack + media MCP | ✅ 已落地 | `682aef13d`：image/video/audio pack 拆分 + `packages/media-mcp/` + 相关回归更新；`43082c38c`：`mediaMcpBridge`（image/video/audio 子域 MCP 优先 + env 启动/回退）接入三媒体 pack + 测试/文档 |
| T5 技能与文档治理 | ✅ 已落地 | `647a2ad7c`：skill allowedTools 一致性门禁、compact 列表、默认披露基线更新；#2668 等并行修复已合入 |
| T6 变体裁剪/最终验收 | ✅ 已落地 | `7fbf68dc4`、`2bb0d9942`、`15069d8fd`、`e73cae964`：`DROP_OFFICE`/`DROP_MEDIA` 变体与构建脚本；bundle metafile 对 office/office-doc/office-mail/office-calendar/tool-office/tool-media 命中均为 0；独立 MCP 冒烟通过；`lint:arch` / `lint:infra` 均通过（含超长文件拆分与子包状态枚举登记）；`776297181`：office/media-mcp 可部署 Streamable HTTP 传输（Bearer 鉴权/healthz/会话）+ 测试/独立 smoke/Dockerfile/GitHub Actions/远程部署文档 |
| T7 核心锁定与动态导航 | ✅ 已落地 | `01881ef79` + `aeb44cf13`：`CORE_NAV_ENTRIES`/`EXTENSIBLE_NAV_SLOTS`/`ExtensionNavRegistry` + 动态模块注册 + 测试 |
| T8/T9/T10 Workbench 扩展/试点 | ✅ 已落地 | `4772b21be`、`eeae36108`、`2ce9b1cb1` + R1 补强：workbench-sdk/manifest（manifestVersion/本地化 label/ext moduleId/闭合能力权限/规范字节）、HostBridge capability token、iframe sandbox/CSP、ExtensionHost fail-closed/update 重批/MCP 协调、extension grant/市场回滚审计、/v1/app/info 扩展视图、wb-evals 试点与协议文档 |

> 规则：本表只写 commit/issue 证据，不写感受；§2 的数量基线以 T0 脚本输出 `.trae/architecture/office-media-pack-baseline.json` 为准，不在此手写复制。

---

## 2. 现状与问题（本次架构分析结论）

### 2.1 模型上下文层已部分控制

- `app/src/tools/toolSurfaceProfile.ts` 已有 `minimal/lean/standard/full` 四档；office/media 等长尾工具不在默认披露面，经 `tool_search` 发现。
- `app/src/tools/utils/toolCategoryData.ts` 已有 `CAPABILITY_PACKS`（`media_image/media_video/media_audio/doc_extra` 等）与 `TOOL_PACK_*` kill-switch。
- 当前默认披露面约 15 个工具、1952 provider surface token（基线见 `.trae/architecture/tool-disclosure-baseline.json`）。
- **但 `CAPABILITY_PACKS` 目前是可见性/灰度开关，不是安装/加载开关；`defaultIn` 注释明确为声明性元数据，未接运行时判定。**

### 2.2 代码/依赖/启动层仍然臃肿

| 证据 | 影响 |
|---|---|
| `app/src/tools/factories/builtinToolRegistry.ts` 顶层静态 import `@openliri/tool-office`（`DocGenerateTool/createPDFTool/FileConvertTool`）与 `@openliri/tool-media`（15 个媒体工具类） | 即使运行期 profile 不展示，bundle 仍包含领域代码；`BUILTIN_TOOL_FACTORIES` 引用全部工厂，无法靠运行期 `CORE_MINIMAL` 裁剪 |
| `packages/tool-office/package.json` 依赖 `@openliri/office`、`mammoth`、`xlsx` | 文档工具拖入整个 office 包与两个第三方库 |
| `packages/office/package.json` 依赖 `ical.js`、`imapflow`、`nodemailer` | doc/mail/calendar 混在一个包，只用文档也安装 mail 依赖 |
| 包规模（当前 checkout 统计）：`packages/office` 97 文件/29.7k TS 行、`tool-media` 76/21.3k、`tool-office` 37/10.3k | 主包与启动/内存持续背负重依赖代码 |
| `app/src/modules/doc/DocModule.ts` 静态 import `DocLifecycleService`；`BootPipelineIntegrator.ts` 静态 import `createOfficeRouteFacade` | 即便 HTTP/模块动态加载，入口依赖图仍含 office |
| `app/src/tools/media/MediaModule.ts` 在 `onReady()` 一次注册 17 个 media 工具，`createMediaModuleTools` 静态 import `@openliri/tool-media` | media 模块 deferred 但仍整体加载/注册 |
| `app/scripts/variant-matrix.ts` 只以 `DROP_CHANNELS_ALL`/`DROP_UI` 做编译期裁剪；`generatedLazyLoaders.ts` 不包含 office/media | core/personal/coding 变体仍携带 office/media 代码与依赖 |

### 2.3 Skill 不能作为执行封装层

- `packages/tool-agent/src/tool-agent/SkillTool/SkillTool.ts` 的 `executePromptSkill` 仅返回 prompt/template 文本；`allowedTools` 只作为展示/上下文元数据，未在运行期限制工具池。
- `EXECUTABLE_SKILLS` 默认关闭，`skill_run` deferred/需审批；可执行技能只适合轻量脚本，不适合办公渲染、媒体编解码、流式 UI、审批与 artifact 管线。
- 现有 `office-*` skill 已存在（约 12 个），其职责是教模型如何调用工具，不是工具本身。

---

## 3. 目标架构

### 3.1 分层

```text
Host 核心（始终内置）
├─ file_read/file_write/file_edit/bash|powershell/grep/glob
├─ web_search/web_fetch/agent/todo_write/skill/tool_search
├─ ToolRegistry + 权限/审批/沙箱/审计 + tool_search + 工具披露预算
├─ CapabilityPackRegistry（installed / enabled / loaded）
└─ MCP Client/Manager（启动批准、进程清理、认证、工具桥接）

Optional Capability Packs（按需安装/加载）
├─ office-doc pack：doc_generate / office:edit / pdf / file_convert / render
├─ office-mail-calendar pack：mail:* / calendar:*
├─ media-image pack：image / image_generate / image_analysis / svg / display
├─ media-video pack：video / video_generate / camera / video_analysis
└─ media-audio pack：audio_play / music / tts / voice_input

MCP Servers（默认进程外，host-neutral）
├─ office-mcp：包装 officecli / Office COM / LibreOffice / pdf 工具
├─ media-image-mcp：云端 provider + 本地图像引擎
├─ media-video-mcp：生成/分析/ffmpeg sidecar
├─ media-audio-mcp：TTS/STT/音乐/音频播放
└─ mail-calendar-mcp：SMTP/IMAP/CalDAV/Cal/Schedule

Prompt Skills（只做流程指引）
└─ office-* / doc-workflow / media-*；随 pack 分发，默认仅保留 compact 说明
```

### 3.2 关键原则

1. **能力包生命周期状态（`unloaded` / `installed` / `enabled` / `loaded`）**：`unloaded`（未安装或已卸载）、`installed`（文件/依赖已安装，未启用）、`enabled`（用户/策略允许，未加载）、`loaded`（本进程已动态加载并注册工具/runtime meta）。只有 `loaded` 才注册工具、出现在 `tool_search` 与披露面。完整状态机/幂等/卸载语义见 §3.5。
2. **`CAPABILITY_PACKS` 升级**：保留现有 `TOOL_PACK_*` kill-switch 语义；新增 pack manifest（id、工具名+工具级风险、依赖 npm、外部 sidecar、skills、生命周期、MCP server 配置、fallback 策略）。`defaultIn` 只作为 profile 默认选择，不再只是注释；宿主风险/权限以**工具级**治理为准（pack 的 `risk` 只是默认提示）。
3. **MCP 为执行面**：领域重能力优先由 MCP Server 提供；Liri 侧工具只是 MCP 工具的薄代理（`McpToolWrapper`），不复制业务实现；无 MCP 时保留最小内置 fallback（如无 officecli 的原生 docx/xlsx/pptx 生成、`pdf`/`file_convert`）。
4. **宿主安全边界不外包**：权限、审批、沙箱、工作区根限制、审计、artifact 路径、模型上下文披露全部由宿主决定。MCP Server 只能声明风险/依赖，不能自行决定放行。
5. **Prompt Skill 降级为文档**：工具使用说明压缩为技能/描述/mini prompt；不再用 `allowedTools` 假装工具限制，除非未来真的实现执行期过滤。
6. **跨宿主复用**：MCP Server 只依赖 MCP 协议与标准环境；Liri/DSH 各自实现 MCP client、权限与展示薄适配层。若宿主需要 UI 面板/设置，另提供宿主适配器，不污染 MCP Server。

### 3.3 MCP 协议约定

- **Transport**：本地 sidecar 首选 stdio（与 officecli 现状一致）；长驻/远程 provider 用 Streamable HTTP/SSE；进程退出由 MCP manager 统一回收。
- **Tools**：所有领域工具使用 JSON Schema；MCP `tools/list` 保持协议标准，**宿主侧投影**（`toolSurfaceProfile` / bridge）负责描述裁剪（单工具 ≤ 800 字符、默认列表只暴露 name + 1 行 summary），完整用法由 resources/技能按需加载。
- **Resources**：模板、字体清单、office 文档结构示例、媒体 provider 能力清单作为 MCP resources，不塞进 tool description。
- **Prompts**：可复用工作流模板（如 office-edit/office-render）作为 MCP prompts 或独立 `SKILL.md`，根据宿主能力二选一注入。
- **结果**：大文件/图片/音视频输出优先写宿主允许的工作区路径并返回 artifact/path 引用，不通过 JSON base64 内联；必须给出 mime、size、checksum/校验结果（如 docx 回读校验）。
- **生命周期**：启动前需宿主批准/配置指纹校验（沿用 `MCP_SERVER_NOT_APPROVED` 语义但修复 fingerprint 漂移）；MCP manager 负责超时、健康检查、孤儿进程清理（关联问题 #2636）。
- **权限/审批**：MCP 工具默认走 host 风险分类与权限链；对 `office:*`/`media_*`/`mail:*` 保持现有 TG01/TG02 语义，禁止用 MCP 工具绕过 `sandboxCoversAsk` / 审批。
- **宿主根/artifact 契约（跨宿主必需）**：MCP Server 启动时由宿主通过 MCP `roots`（或显式 `workspaceRoot` 参数）提供允许写入的根目录；只接受已校验的相对路径/根内路径，返回 `{ path, mime, size, checksum }`。禁止写任意绝对路径，越界返回结构化 `permission_denied` / `invalid_path`；Windows 路径需按大小写不敏感与 `\`/`/` 归一化测试。
- **取消 / 超时 / 版本**：遵循 MCP 规范（initialize/version 协商、notifications/cancelled、stdio framing）；宿主统一超时与取消透传，MCP server 不得再做双重超时竞争；不支持的 `apiVersion`/方法返回结构化错误，不得静默降级。
- **结果语义**：MCP 错误/取消不得标成功；`failureKind`、`retryable`、`backend: 'mcp' | 'builtin'` 由桥接层统一投影，风险/审批仍由宿主判定。

### 3.4 DSH 等通用宿主复用策略

- **可直接复用**：MCP Server（tools/resources/prompts）、标准 `SKILL.md`/usage 文档、JSON Schema 与错误码、结构化 artifact 约定。
- **不可直接复用**：Liri 的审批卡 UI、artifact 渲染面板、会话/记忆/PDCA 编排、工具披露预算、路径/沙箱实现。它们由各宿主实现薄适配。
- **DSH 集成形态**：优先按 MCP client 方式接入 MCP Server；若 DSH 需要原生插件清单/设置页，则在 DSH 侧提供薄适配器，不把 DSH 特有逻辑写进 MCP Server。
- **验证**：每个 MCP Server 用 MCP Inspector/另一宿主 client 做独立冒烟：`initialize → tools/list → tools/call`、取消、错误、资源读取，确认不依赖 Liri 进程内模块。
- **双宿主约定**：Liri 与 DSH 共用同一份 MCP server 与 JSON Schema/错误码；宿主差异（审批、artifact 展示、权限策略、路径根传递）只在各自适配层实现，不进 MCP server。

### 3.5 能力包状态机与生命周期（对应 §5 接口）

| 状态 | 含义 | 跨重启持久化 | 工具可发现/可调用 |
|---|---|---|---|
| `unloaded` | 未安装，或已卸载（初始/终态） | 否 | 否 |
| `installed` | 文件/依赖已安装，未启用 | 建议是（配置层） | 否 |
| `enabled` | 用户/策略允许，尚未加载到进程 | 建议是（配置层） | 否 |
| `loaded` | 本进程已动态加载并注册工具/runtime meta | 否（运行态） | 是 |

| 当前状态 | 操作 | 结果 |
|---|---|---|
| `unloaded` | `install(id)` | → `installed`（递归 install `requires`） |
| `installed` | `enable(id)` | → `enabled`；kill-switch 关闭 ⇒ 返回 `false` 且状态不变 |
| `enabled` | `load(id)` | → `loaded`（动态 loader 注册工具 + runtime meta）；loader 抛错 ⇒ 退回 `enabled` 并抛出可诊断错误 |
| `unloaded` | `enable(id)` / `load(id)` | 自动先 `install`（`load` 还会自动 `enable`），保持幂等 |
| `enabled` / `loaded` | `install` / `enable` | 幂等 no-op / 返回 `true` |
| `loaded` | `unload(id)` | 注销工具与 runtime meta、执行 cleanup、→ `unloaded`（重新启用需再走 enable/load） |
| `loaded` | 存在在飞调用时 `unload` | 先拒绝新调用并 drain / 超时取消在飞调用，再注销（T2/T3 实现需补，见 §6.7） |

约定：
- 当前 `CapabilityPackRegistry` 为**进程内单值状态**（`unloaded/installed/enabled/loaded`）；`installed/enabled` 的跨重启持久化在设置/配置层实现，启动时按配置重放 `install/enable`，`loaded` 不在启动期自动加载（由 profile/`defaultIn` + 策略决定）。
- `load` 失败的 `error` 态、重试入口与用户可见降级由管理 API/UI 暴露（后续迭代）；不得把加载失败当成成功。
- 兼容：`TOOL_PACK_*` kill-switch 始终可关闭（关闭时 `enable/load` 返回 `false`、不注册工具）。

### 3.6 Fallback 矩阵与降级语义（建议默认，T2/T3 前冻结）

| pack / 工具域 | MCP 主路径 | MCP 不可用时 fallback | fallback 位置 | 建议默认安装/启用（待 §8 确认） |
|---|---|---|---|---|
| `office-doc`（`doc_generate`/`office:edit`/`pdf`/`file_convert`/`document_render`） | `office-mcp` | 原生 docx/xlsx/pptx 生成 + `pdf`/`file_convert`（仅 manifest 声明范围） | 独立动态 chunk / optional pack，**不得回到 core 静态 import** | 已安装未启用 |
| `office-mail-calendar`（`mail:*`/`calendar:*`） | `mail-calendar-mcp` | 无 ⇒ 返回结构化 `env_unavailable` | — | 未安装 |
| `media-image` | `media-image-mcp` | 最小内置 fallback（仅显式 enabled 时加载） | 独立动态 chunk | 已安装未启用 |
| `media-video` | `media-video-mcp` | 无 ⇒ 结构化 `env_unavailable`（sidecar 缺失给安装提示） | — | 未安装 |
| `media-audio` | `media-audio-mcp` | 最小内置 fallback（不引入未声明重依赖） | 独立动态 chunk | 未安装 |

降级语义（所有工具统一）：
- 是否允许 fallback 由 manifest `fallback: 'builtin' | 'none'` 声明，且仅在宿主显式启用对应 pack 时可用；未声明/未启用 ⇒ 返回结构化错误，不自动载入 core 实现。
- 降级**不得静默**：工具结果与事件需带 `backend: 'mcp' | 'builtin'`、`degradedReason`（如 `mcp_unavailable` / `sidecar_missing`）；两种实现必须遵循同一结果/错误契约（mime/size/checksum、`failureKind`、`retryable`）。

---

## 4. 任务分解（实施计划）

> 以下为待执行任务；每一步应独立可测、可回滚。先做 T0/T1 的拆包与依赖边界，再做 MCP 外置。

### T0 基线与门禁（先量化“臃肿”）

**Files**
- Create: `app/tests/architecture/officeMediaPackBoundary.test.ts`
- Modify: `app/scripts/measure-tool-disclosure.ts`（或新增 `app/scripts/measure-domain-pack-size.ts`）
- Modify: `.trae/architecture/tool-disclosure-baseline.json`（若需记录新指标）

- [x] **Step 1**：记录基线：`packages/office`、`tool-office`、`tool-media` 的文件数/TS 行数；`app/package.json` 依赖；默认启动后已加载模块列表；当前 default/standard profile 的 provider surface token。
- [x] **Step 2**：新增静态边界测试：默认 core 入口静态 import 图中不得出现 `@openliri/tool-office`、`@openliri/tool-media`、`@openliri/office`（在 pack 未启用时）；允许 `MCPToolWrapper` 动态桥接。
- [x] **Step 3**：新增构建体积/依赖报告（脚本输出 JSON），记录 `tool-office`/`tool-media`/`office` 是否进入默认变体 bundle。
- [x] **Step 4**：运行 `bun run typecheck` 与新增测试，提交基线报告（不改变功能）。

**Acceptance**：基线数字可复现；边界测试在现状下先红（证明当前静态 import 存在），后续 T1/T2 后转绿。

### T1 拆依赖边界与静态 import

**Files**
- Modify: `packages/office/package.json`、`packages/office/src/office/index.ts`（拆 `doc/mail/calendar` 入口，或新建 `packages/office-doc` / `office-mail-calendar`）
- Modify: `packages/tool-office/package.json`、`packages/tool-office/src/tool-office/index.ts`
- Modify: `app/src/tools/factories/builtinToolRegistry.ts`
- Modify: `app/src/bootstrap/pipeline/BootPipelineIntegrator.ts`
- Modify: `app/src/modules/doc/DocModule.ts`

- [x] **Step 1**：拆 `@openliri/office` 的依赖/导出边界：至少让 `tool-office` 不依赖 mail/calendar 的 `imapflow/nodemailer/ical.js`（可将 mail/calendar 移到独立子包，或至少拆成按 subpath 加载且依赖分声明）。
- [x] **Step 2**：`builtinToolRegistry.ts` 移除 `@openliri/tool-office`、`@openliri/tool-media` 顶层静态 import；把领域工厂迁到 pack 注册入口，核心 registry 只保留 L0 工具与 `registerPackTools()` 接口。
- [x] **Step 3**：`BootPipelineIntegrator` 的 `createOfficeRouteFacade` 改为条件/动态 import；`DocModule` 的 `DocLifecycleService` 改为模块加载时动态 import。
- [x] **Step 4**：运行 T0 边界测试，确认 core 静态依赖图不含 office/media；运行 typecheck 与现有工具测试。

**Acceptance**：无 pack 启动时 core 依赖图干净；现有启用 pack 的工具名/行为不变；office-doc 单独安装不引入 mail/calendar 依赖。

### T2 能力包生命周期与动态工具注册

**Files**
- Create: `app/src/tools/packs/types.ts`、`app/src/tools/packs/CapabilityPackRegistry.ts`、`app/src/tools/packs/officePacks.ts`、`app/src/tools/packs/mediaPacks.ts`
- Modify: `app/src/tools/utils/toolCategoryData.ts`、`app/src/tools/utils/ToolManagerUtils.ts`、`app/src/tools/toolSurfaceProfile.ts`
- Modify: `app/src/tools/ToolSearchTool/toolSearchSupport.ts`（仅 installed+loaded pack 可发现）
- Test: `app/tests/tools/capabilityPackLifecycle.test.ts`

- [x] **Step 1**：定义 `CapabilityPackManifest`（id、tools、skills、risk/toolRisks、deps、sidecar/mcp、module lifecycle、fallback）与四态 `unloaded/installed/enabled/loaded`（状态机见 §3.5）；`CAPABILITY_PACKS` 从静态可见性表升级为 manifest 数据源（兼容旧 `TOOL_PACK_*` flag）。
- [x] **Step 2**：实现 `CapabilityPackRegistry.install/enable/load/unload`；`load` 时动态 import 工具工厂/模块并注册 `RuntimeToolMeta`，`unload` 时注销工具与 meta（沿用 `MediaModule` 的 disposer 语义）。
- [x] **Step 3**：`ToolManagerUtils` 按 pack 加载器动态构造；`toolSurfaceProfile` 的 profile 只做披露裁剪，不承担加载；未 loaded pack 不出现在 `tool_search` 结果与 `getToolSchemas`。
- [x] **Step 4**：测试：未启用 pack 工具不可调用/不可发现；启用后出现且权限/风险元数据正确；卸载后工具、meta、缓存清理完整；旧 `TOOL_PACK_*` kill-switch 仍可关闭。

**Acceptance**：office/media pack 可选加载/卸载；core 启动不注册领域工具；默认披露 token 不退化；`TOOL_PACK_*` 兼容。

### T3 Office MCP Server 与 Liri office pack 接入

**Files**
- Create: `packages/office-mcp/`（或独立 `apps`/`packages` 内 server：`package.json`、`src/server.ts`、`src/tools/*.ts`、`tests/*.test.ts`）
- Modify: `app/src/modules/doc/docLifecyclePorts.ts`、`packages/mcp/src/mcp/serverLaunchGate.ts`、`app/src/tools/packs/officePacks.ts`
- Test: `app/tests/mcp/officeMcpPack.test.ts`

- [x] **Step 1**：实现最小 `office-mcp` stdio server：工具 `doc_generate`、`office_edit`、`pdf`、`file_convert`、`document_render`；resources 提供模板/文档结构；prompts 提供 `office-edit`/`office-render` 工作流；输出走文件路径/artifact 而非 base64。
- [x] **Step 2**：Liri office pack 优先连接 `office-mcp`（启动批准 + 工具桥接 + 风险声明）；MCP 不可用时按现有能力降级到内置 fallback（保留 `pdf`/`file_convert`/原生生成）。
- [x] **Step 3**：保持 wire 名与现有工具名兼容（`office:edit`/`office_edit` 等映射）；MCP 工具 schema 描述压缩到约定预算；权限/审批走宿主 ToolRegistry/权限链。
- [x] **Step 4**：测试：MCP 可用/不可用两路径；中文文件名/大文件/只读权限/取消/超时；进程退出清理；与现有 office tests 行为 parity。

**Acceptance**：office 能力可独立 MCP 进程运行；Liri 主包不依赖 officecli/office 实现；不绕过审批/沙箱；`office-mcp` 可被独立 MCP client 调用。

### T4 媒体分 pack 与 media MCP 化

**Files**
- Create: `packages/media-mcp/`（或按 image/video/audio 拆多个 server）
- Modify: `app/src/tools/media/MediaModule.ts`、`app/src/tools/packs/mediaPacks.ts`、`packages/tool-media/package.json`
- Test: `app/tests/tools/mediaPackSplit.test.ts`

- [x] **Step 1**：把 `media_image/media_video/media_audio` 三包从 `createMediaModuleTools()` 一次性创建拆成独立动态 loader；每包仅加载自身工具/依赖。
- [x] **Step 2**：实现 `media-*-mcp` 最小能力（先选一个高频子域，如 `media_image` 或 `media_audio` 作 pilot），输出大图/音频落 artifact 路径；云端 provider 凭据留在 server/宿主凭据存储，不进工具 schema。
- [x] **Step 3**：Liri media pack 通过 MCP 桥接或内置 fallback；`MediaModule.onReady` 不再一次注册 17 个工具，改为按 enabled pack 加载。
- [x] **Step 4**：测试：只启用 image 包不加载 video/audio 代码；MCP/内置两条路径结果结构一致；卸载后无残留工具/进程；媒体生成失败归因清晰。

**Acceptance**：三媒体子包独立安装/加载；默认不启动媒体 server；媒体工具仍可经 `tool_search` + 审批执行。

### T5 技能与文档治理

**Files**
- Modify: `packages/tool-agent/src/tool-agent/SkillTool/SkillListTool.ts`、`packages/skills/src/skills/loaders/sources/BundledSkillLoader.ts`、`packages/skills/src/skills/services/SkillInjectionService.ts`
- Modify: `app/src/tools/toolSurfaceProfile.ts`（如将 skill 默认披露纳入评审）
- Test: `app/tests/skills/skillMetadataConsistency.test.ts`

- [x] **Step 1**：按 #2654 修正 `limits`/`allowedTools` 矛盾：limits 按技能实际能力派生；修正 office-verify/office-render/office-edit 的 allowedTools 与 description 一致性；增加一致性门禁。
- [x] **Step 2**：按 #2655 缩 `skill(op=list)` 输出（默认 compact，完整元数据 `op=view` 或筛选）；`<available_skills>` 加一行 compact description；评估将 `skill` 纳入默认披露/按需预披露（更新 `tool-disclosure-baseline.json`）。
- [x] **Step 3**：skill 文档随 pack 分发，MCP prompts/resources 与 skill 文档不重复堆叠；`allowedTools` 要么在运行期强制执行（#2653），要么明确改名/移除误导展示。
- [x] **Step 4**：测试技能发现/列表体积/元数据一致性；默认会话有可用技能时无需额外 `tool_search`。

**Acceptance**：技能元数据不再自相矛盾；技能发现减少 1–2 次 tool_search；默认披露预算受控。

### T6 变体裁剪、MCP 复用与最终验收

**Files**
- Modify: `app/scripts/variant-matrix.ts`、`app/scripts/build-variant.ts`、`app/src/bootstrap/generatedLazyLoaders.ts`（按变体生成）
- Create: `docs/office-media-mcp/README.md`（跨宿主接入说明/工具协议/schema 版本/示例）
- Modify: `.trae/architecture/tool-disclosure-baseline.json`

- [x] **Step 1**：为 `core`/`personal`/`coding` 变体提供 `DROP_OFFICE`/`DROP_MEDIA`（或其他 manifest 选择）编译期裁剪；`enterprise` 可选启用 office/mail/calendar pack；验证默认变体 bundle 不含 office/media 实现。
- [x] **Step 2**：补充 DSH/第三方宿主接入文档：MCP stdio/HTTP 启动命令、tools/resources/prompts 清单、认证/环境变量、artifact 路径、权限要求、版本兼容；提供 MCP Inspector/独立 client 冒烟脚本。
- [x] **Step 3**：最终验收：`bun run typecheck`、相关测试、`lint:arch`、build variant dry-run、工具披露预算门禁、MCP 独立冒烟、默认启动加载模块/内存对比、安装包体积对比。
- [x] **Step 4**：更新本文件状态头与证据记录；如分阶段发布，记录 feature flag 默认值与回滚步骤。

**Acceptance**：默认变体体积/依赖/启动加载下降；启用 pack 后功能 parity；MCP server 可跨宿主调用；所有安全/权限/审计门禁保持通过。

---

## 5. 关键接口约定（实施时锁定）

```ts
// app/src/tools/packs/types.ts
export type CapabilityPackState = 'unloaded' | 'installed' | 'enabled' | 'loaded';

export interface CapabilityPackManifest {
  id: string;                       // office-doc / media-image ...
  tools: readonly string[];         // wire 名保留既有契约；MCP 别名映射见 T3
  /** 可选：工具级风险覆盖；宿主以工具级治理为准（pack 的 risk 仅默认提示） */
  toolRisks?: Readonly<Record<string, 'read' | 'write' | 'high'>>;
  skills?: readonly string[];
  risk: 'read' | 'write' | 'high';  // 默认风险（未列 toolRisks 时）
  requires?: readonly string[];     // 其他 pack
  npmDependencies?: readonly string[];
  sidecars?: readonly string[];     // officecli / libreoffice / ffmpeg ...
  mcpServer?: string;               // 由 McpServerManager 管理
  moduleId?: string;                // doc/media/mail/calendar
  fallback?: 'builtin' | 'none';
  defaultIn?: readonly ToolPackProfile[]; // profile 默认选择（声明性；仍受 enabled/loaded 控制）
}
```

- `CapabilityPackRegistry` 暴露 `getState(id)`、`install(id)`、`enable(id)`、`load(id)`、`unload(id)`、`listLoaded()`；所有操作幂等、可回滚；状态转移与在飞调用语义以 §3.5 为准（`load` 失败退回 `enabled` 并抛出可诊断错误）。
- `ToolManagerUtils` 只对 `loaded` pack 的工具执行 loader；`ToolSearchTool` 只检索已 loaded pack；`toolSurfaceProfile` 只做模型面投影；pack `load/unload` 后必须使 `tool_search`/schema 缓存失效。
- MCP 工具代理必须保留 `toolName`、`riskClass`、`inputSchema`、`failureKind`、`retryable` 语义；不得把 MCP 错误文本当作成功。
- 每个工具需登记一张单一映射：**现有 wire 名 ↔ MCP 名 ↔ 别名 ↔ 工具级风险 ↔ 权限**（T3/T4 开工前补全并加测试；禁止改名改变权限或工具发现；pack 未加载时旧名调用返回结构化 `not_found`/`pack_unloaded`，不得静默落到其它实现）。

---

## 6. Review Focus（实施时最易出问题的输入/条件）

1. **MCP server 未安装/未启动/进程崩溃**：宿主应显示明确 degraded 状态并保留内置 fallback，不能把工具调用静默返回空成功。
2. **旧 wire 名/别名兼容**：`office:edit` → `office_edit`、`media_*`、`mail:*`、`calendar:*` 的旧调用方/技能/测试必须仍可解析；禁止改名改变权限或工具发现。
3. **卸载/禁用 pack 后残留**：工具、运行期元数据、MCP 子进程、缓存、已打开 SSE/artifact 引用必须清理；重新启用不得重复注册。
4. **MCP 工具权限绕过**：MCP server 自报的只读/安全不得直接决定宿主放行；必须经宿主权限/审批/TG01/TG02，sandbox fail-closed 仍生效。
5. **跨宿主能力差异**：DSH 等宿主可能没有 Liri 的 artifact/审批/根目录约束；MCP server 必须对缺少宿主能力返回结构化错误，而不是写任意绝对路径或要求 Liri 内部对象。
6. **降级/双后端一致性**：MCP 与内置 fallback 的结果结构/mime/校验字段必须同一契约；结果/事件必须带 `backend: 'mcp' | 'builtin'` 与 `degradedReason`，不得静默切换导致模型/用户误判；fallback 未安装/未启用返回结构化错误。
7. **在飞调用与卸载竞态**：`unload`/禁用 pack 时先拒绝新调用，drain 或超时取消在飞调用，再注销工具/runtime meta 与 cleanup；热重载/重新启用不得重复注册或泄漏进程、timer、listener、缓存。
8. **不可信 MCP 输入**：`tools/list` 描述、resources、prompts 作为外部不可信文本截断并标记，防 prompt injection；工具名/字符串做白名单与 schema 校验，不直接拼 shell/路径；`tool_search` 索引与提示词缓存需在 pack 变更后失效。
9. **凭据与进程隔离**：MCP/扩展进程默认不可信；manifest 的 `permissions` 只是声明与授权依据，**不能约束进程自身能力** ⇒ 需 OS 沙箱/受限账户/容器或明确的信任等级；凭据经宿主 credential store 或一次性 scoped token 注入，不进 manifest/页面/日志/工具 schema。
10. **Windows/兼容性与数据迁移**：路径归一化/大小写/长路径/中文文件名；旧会话、知识库与历史 tool 块中的 artifact 引用与工具名别名在 pack 未加载/升级/降级后仍可解释（结构化错误或只读展示），不得崩溃或丢渲染。

---

## 7. 风险与取舍

| 风险 | 影响 | 缓解 |
|---|---|---|
| MCP 进程生命周期/僵尸进程 | 资源泄漏、启动慢 | 复用/增强 `McpServerManager` 清理与启动批准；单 manager 管理子进程；回归 #2636 类问题 |
| MCP 工具描述/schema 膨胀 | 模型上下文回升 | 单工具描述预算、resources/prompts 分层、`tool_search` 延迟披露、默认 compact list |
| MCP 延迟/通信失败 | 工具超时/错误归因 | 明确 timeout/retryable/failureKind；超时取消透传；fallback 策略；不要双超时竞争（参考 #2649） |
| 拆包引发依赖/类型/构建回归 | 主应用无法启动或功能缺失 | T0 基线与边界测试；分阶段 feature flag；保留 fallback；逐包迁移 |
| 技能/插件元数据继续漂移 | 模型误选工具/安全误解 | T5 一致性门禁；#2653/#2654/#2655 修复后再做 MCP 迁移 |
| 跨宿主复用过度承诺 | MCP 无法覆盖 UI/审批 | 文档明确 MCP + 宿主薄适配边界；DSH 适配单独列任务 |

---

## 8. 待确认决策

1. **首批试点**：建议先 `office-doc`（officecli MCP + 原生 fallback），还是先 `media-image`（较重但依赖清晰）？
2. **默认安装策略**：office/媒体 pack 默认“未安装”还是“已安装未启用”？core/personal/coding/enterprise 各自默认包含哪些 pack？
3. **内置 fallback 保留多久**：`pdf`/`file_convert`/原生 docx 生成是否长期留 core，还是也进 office-doc pack？
4. **MCP 传输**：本地 stdio 起步，云端 provider 是否统一 Streamable HTTP？
5. **DSH 适配优先级**：先做 MCP server 独立冒烟，还是同时做 DSH 侧 MCP 接入适配？
6. **分发形态**：`office-mcp`/`media-mcp` 放 monorepo 独立 packages，还是独立仓库/安装商店？

---

## 9. 工作台模块分层（Kernel / Host optional / MCP / UI extension）

> 当前工作台是 [`client/src/config/navRegistry.ts`](../../client/src/config/navRegistry.ts) 的编译期静态目录（按 8 组组织、约 30+ 个入口），[`client/src/config/builtinModules.ts`](../../client/src/config/builtinModules.ts) 仅有 5 个前端模块，绝大多数 workbench entry 没有 `moduleId` 门控。本节先锁定“哪些必须留在宿主、哪些可以外置”。

### 9.1 判定标准

| 等级 | 判定 | 处理 |
|---|---|---|
| **Kernel locked（内核必须）** | 会话/循环/工具执行、安全/权限/审批/沙箱、模型与凭据、文件/项目/会话事实源、MCP/插件/技能扩展宿主、审计/观测、导航壳 | 第一方保留，第三方不得替换；最多开放受控扩展槽 |
| **Host optional（宿主可选模块）** | 需要宿主后台生命周期、DB、调度、审批连续性的第一方功能（cron/workflow/autoreply/knowledge/evals 等） | 留宿主，但可拆成可选模块/包；UI 可插件化 |
| **Domain MCP（可 MCP 化）** | 外部领域执行能力，不直接持有会话/权限/密钥事实源（office/media/mail/calendar/browser 等） | 独立 MCP Server + 薄宿主 pack |
| **Workbench UI extension** | 页面/导航/卡片/表单，本身不是执行能力 | 宿主做动态 UI 扩展 + 沙箱/能力桥；不要用 MCP 冒充 UI |

### 9.2 工作台入口归类（按当前 8 组）

| 分组 | 入口 | 分类 | MCP / 第三方扩展结论 |
|---|---|---|---|
| **modules** | `projects` | Kernel locked | 项目/会话/工作区边界在宿主；不可替换 |
| | `notebook-notes` | Host optional / UI extension candidate | 笔记工具可 MCP 化，UI 可做第三方扩展；需宿主存储桥 |
| | `knowledge` | Host optional（RAG/记忆强耦合） | 检索/写入工具可做 MCP，但索引/上下文注入/记忆留在宿主 |
| | `wb-office` | **Domain MCP**（office-doc/mail/calendar pack） | ✅ 最先做 `office-mcp`；UI 可随 pack 分发 |
| | `wb-media` | **Domain MCP**（media-image/video/audio） | ✅ 按子域拆 MCP；大产物走 artifact path |
| **agent** | `wb-agent` / `wb-council` / `wb-agent-advanced` | Kernel locked | Agent 循环/角色/工具策略/审批必须在宿主 |
| | `wb-evals` | Host optional / UI extension | 评测引擎可宿主/插件；报告 UI 适合第三方扩展 |
| **automation** | `wb-cron` | Kernel/host locked（调度需跨重启） | 不用 MCP 替代调度器；可开放任务模板/触发插件 |
| | `wb-workflows` | Host optional runtime | 执行/审批/恢复留宿主；第三方贡献节点/模板 |
| | `wb-task-board` | Host optional UI | 任务事实源/并发在宿主；页面可扩展 |
| | `wb-autoreply` | Host optional | 渠道预处理留宿主；可做可选模块/插件 |
| **capability** | `wb-models` | **Kernel locked** | 模型/供应商/路由控制面，禁止第三方替换 |
| | `wb-skills` | Kernel locked（注册/注入） | 技能内容可第三方分发；管理/注入留宿主 |
| | `wb-mcp` / `wb-plugins` | **Kernel locked** | 扩展宿主/授权/生命周期本身，绝不由扩展接管 |
| | `wb-terminal` | Kernel locked | shell/沙箱/审批/PathGuard 是安全边界 |
| | `wb-browser` | Host optional + MCP candidate | 浏览器驱动可 MCP/插件 sidecar；窗口/权限留宿主 |
| **connect** | `wb-channels` | Kernel framework | 渠道框架留宿主；具体 channel connector 可第三方插件 |
| | `wb-permissions` / `wb-apikeys` / `wb-oauth` | **Kernel locked** | 安全/凭据控制面，禁止第三方 UI 接管 |
| **observability** | `wb-dashboard` / `wb-usage` / `wb-logs` / `wb-sandbox` / `wb-security` / `wb-bg` | **Kernel locked** | 核心监控/审计页留宿主；只开放 widget/面板扩展槽 |
| **content** | `wb-files` | Kernel locked | 文件/路径/工作区权限在宿主；不可外包 |
| | `wb-voice-test` / `wb-tts` / `wb-image` | Domain MCP + UI extension | 后端媒体能力 MCP；页面可由媒体 pack/第三方 UI 扩展提供 |
| **personal** | `wb-user` / `wb-help` | Kernel locked UI | 账号/帮助壳留宿主 |
| | `wb-liri` / `wb-buddy` | Host optional / third-party UI candidate | 个人助手类 UI 可作为扩展试点，不触碰控制面 |

### 9.3 结论

- **必须锁死的控制面**：`models`、`skills` 注册/注入、`mcp`、`plugins`、`permissions`、`apikeys`、`oauth`、`terminal`、`sandbox`、`security`、`logs`/`usage`/`dashboard`/`bg`、`agent` 角色/执行、`projects`/`files` 数据与权限边界。
- **优先 MCP 化领域**：office、媒体（image/video/audio/TTS/STT）、mail/calendar、browser/desktop automation（执行器外置但权限/审批留宿主）。
- **优先第三方 UI 扩展试点**：`wb-evals`、`notebook-notes`、`wb-liri`/`wb-buddy`、新的业务域页面；先只做“新增”不再做“替换核心页”。

---

## 10. 第三方 Workbench 扩展协议（双平面 + 宿主桥）

### 10.1 两个独立扩展面，不要混成一个 MCP

```text
第三方包（一个可安装扩展）
├─ MCP Capability（后端执行）
│    ├─ mcpServers: [office-mcp, media-mcp, crm-mcp]
│    ├─ tools/resources/prompts（MCP 标准）
│    └─ 权限/风险/凭据声明 → 宿主安装批准 + 工具披露 + tool_search
└─ Workbench UI（前端页面）
     ├─ workbench-module.json（导航/路由/分组/权限/设置）
     ├─ iframe/webview 或 declarative UI（第三方 JS 不直接进宿主 DOM）
     └─ Host Bridge：通过能力 token 调 MCP/宿主 scoped API
```

**MCP 不能替代 Workbench UI**：MCP 没有 Liri 的 React 路由/导航/i18n/主题；反之 UI 扩展也不能替代 MCP 的跨宿主执行协议。一个业务模块可以只有 MCP、只有 UI，或两者都有。

### 10.2 `workbench-module.json` 草案

```json
{
  "manifestVersion": 1,
  "id": "third-party.crm",
  "name": "CRM",
  "version": "1.0.0",
  "moduleId": "ext.third-party.crm",
  "workbench": {
    "group": "modules",
    "nav": {
      "label": { "default": "CRM", "zh": "客户管理", "en": "CRM" },
      "description": {
        "default": "Manage CRM records",
        "zh": "客户与商机管理"
      },
      "icon": "crm",
      "order": 500
    },
    "ui": {
      "mode": "iframe",
      "entry": "https://plugin-host/.../index.html",
      "apiVersion": 1
    }
  },
  "mcp": {
    "servers": ["crm-mcp"]
  },
  "skills": ["crm-workflow"],
  "capabilities": ["tools", "workbench.ui", "mcp.client"],
  "permissions": ["network:crm.example.com"],
  "settingsSchema": {},
  "integrity": {
    "signature": "…",
    "publisher": "…"
  }
}
```

字段约束：

- **本地化**：第三方无法写入宿主 i18n bundle ⇒ 导航/描述使用 `{ default, zh, en }` 映射（`default` 必填，宿主按 locale 取值并回退 `default`）；禁止用未注册的宿主 `labelKey`（旧 `labelKey` 仅保留给第一方兼容）；
- **`moduleId` 命名空间**：必填且必须带发布者前缀（如 `ext.<publisher>.<name>`）或由宿主分配的稳定 id；禁止占用内置/核心 `moduleId`、工具名、path；
- `manifestVersion`/`workbench.ui.apiVersion` 必须版本协商；字段校验默认**拒绝未知字段**（按版本白名单演进），校验失败 fail-closed；
- 导航条目只能出现在允许的扩展槽（`modules` 新组/`observability-widget`/`connector`/`personal` 等），禁止覆盖 `CORE_LOCKED_NAV_IDS`（`client/src/config/navRegistry.ts` 单一事实源）中的任何 id/path；
- `workbench.ui.mode`：
  - `iframe`/`webview`（第三方默认）：独立 origin/CSP，通过 postMessage RPC + scoped capability token 通信，不能访问宿主 DOM/Store/DB；
  - `declarative`（声明式表单/卡片/表格）：无需第三方 JS，宿主渲染，适合简单配置/数据查看；
  - `trusted`（仅审核/签名第一方或受信发布者）：才允许完整 SDK/React 组件；
- `mcp.servers` 只声明依赖，安装/启动仍经 `McpServerManager` 的批准/指纹/进程清理/权限链；MCP 工具必须走 `tool_search` 与宿主风险分类；
- `capabilities/permissions` 采用 fail-closed：未声明/未授权 ⇒ 不安装/不加载/不路由；采用版本化 JSON Schema 枚举（如 `tools` / `workbench.ui` / `mcp.client` / `config` / `network:<host>` / `fs:workspace-read|write` / `settings`），宿主在安装、加载、敏感调用三处校验；能力变更需重新批准并写审计事件；凭据通过宿主 credential store 或 server 自身保存，不进 manifest/页面/日志/工具 schema；
- 安装/升级/卸载原子化：卸载清理路由、导航、iframe、MCP 子进程、缓存、工具 meta；升级做版本/API 兼容校验与回滚。

### 10.3 当前代码缺口

| 现状 | 缺口 |
|---|---|
| [`navRegistry.ts`](../../client/src/config/navRegistry.ts) `NAV_ENTRIES` 是静态数组 | `coreLocked`/`extensionSlot`/`CORE_LOCKED_NAV_IDS` 元数据与分类测试已落地（`01881ef79`）；仍需拆 `CORE_NAV_ENTRIES` + 运行期 `extensionNavRegistry`，`WorkbenchDirectoryPage`/Sidebar 读取动态合并结果，第三方 URL/route 懒加载 |
| [`builtinModules.ts`](../../client/src/config/builtinModules.ts) 只有 5 个编译期模块 | 需要动态 `moduleId` 注册表 + 后端 `/v1/app/info` 返回已安装扩展；workbench entry 必须有明确分类（`coreLocked` / `extensionSlot` / `moduleId`） |
| [`packages/plugins/src/plugins/utils/pluginCapabilities.ts`](../../packages/plugins/src/plugins/utils/pluginCapabilities.ts) 只有 `tools/config/events` 能力 | 新增独立的 workbench extension host/能力，或不破坏现有插件协议地新增 `workbench` 扩展面；`packages/plugin-sdk` 增加 `WorkbenchExtension` 类型 |
| `moduleDefinitionsCore/Extended` 是静态模块定义 | 区分 core locked 模块与可选扩展模块；扩展包声明自己的 `moduleId`/lifecycle/依赖/数据库/卸载 |
| 工作台页面与 host store/API 深度耦合 | 需要 `HostBridge` 版本化协议（list/call tools、read scoped settings、navigate、artifact、notification）；禁止第三方 import 宿主内部模块 |
| MCP/插件安装已有信任/授权/清理基础 | 复用并增强安装审批、签名、进程清理（#2636）、路径/权限隔离、审计；第三方不能绕过 TG01/TG02 |

### 10.4 安全模型（必须先定）

- 第三方 UI 默认按**不可信**处理：iframe/webview 独立 sandbox、CSP、origin allowlist；宿主只暴露版本化 RPC，不暴露 `window` 内部对象/密钥/DB；
- 核心控制面页面只读/不可替换；第三方最多贡献 widget、tab、数据源、connector、模板；
- MCP/插件进程独立隔离，凭据不落第三方 UI；工具描述/资源内容按不可信外部数据对待，不能把 prompt injection 当成系统指令；
- 供应链：签名/发布者/版本/权限声明/审核/回滚；安装前展示将申请的权限和 MCP server；能力变更需要重新批准；
- 失败语义：扩展崩溃/超时/卸载不阻塞宿主；页面显示 error boundary；工具调用返回结构化 `failureKind`，不伪成功。
- **扩展进程信任模型（必须明确）**：第三方 MCP server/插件进程以其自身 OS 权限运行，宿主 manifest 的 `permissions` 无法强制限制其网络/文件访问 ⇒ 默认按不可信处理：优先在受限 OS 沙箱/低权限账户/容器中拉起，或明确标注“已批准 = 受信代码”的信任等级；宿主只保证不把凭据/内部对象交给未授权扩展。
- **iframe/webview 硬约束**：`sandbox="allow-scripts"`（不授予 same-origin）、CSP `frame-src`/`connect-src`/`script-src` 白名单；`postMessage` 严格校验 `event.origin` + 消息 schema/版本；HostBridge capability token 绑定扩展 id/会话、有 TTL、可撤销、最小 scope。
- **供应链分阶段**：本地开发扩展可无签名但必须显式开启“未签名开发扩展”开关并醒目标注；生产市场强制签名/发布者公钥与吊销；签名覆盖规范化后的 manifest 字节（规范化规则需文档化），安装/升级/能力变更均写审计事件。

---

## 11. 实施任务补充（T7–T10）

### T7 工作台核心锁定与动态导航注册

**Files**
- Modify: `client/src/config/navRegistry.ts`、`client/src/config/builtinModules.ts`、`client/src/stores/root-store/moduleRegistry.ts`、`client/src/components/workbench/WorkbenchDirectoryPage.tsx`
- Modify: `app/src/modules/ModuleDefinitions.ts`（区分 core locked / optional）
- Test: `client/src/config/__tests__/workbenchGroups.test.ts`、`app/tests/modules/workbenchModuleRegistry.test.ts`

- [x] **Step 1**：把当前 `NAV_ENTRIES` 拆成 `CORE_NAV_ENTRIES`（锁定控制面/宿主页）与 `EXTENSIBLE_NAV_SLOTS`（允许第三方新增的分组/位置）；每个 entry 必须有明确分类：`coreLocked: true` / `extensionSlot` / `moduleId`（`extensionSlot` 取值见 `NavExtensionSlot`：`modules` / `observability-widget` / `connector` / `personal`）。
  - **已落地（`01881ef79`，仅元数据，渲染顺序/可见性不变）**：`coreLocked` / `extensionSlot` / `CORE_LOCKED_NAV_IDS`（19 个必备 id + 规格 §9.2 的 Kernel locked 入口）+ `workbenchGroups.test.ts` 分类/互斥/名单一致性测试；剩余：`CORE_NAV_ENTRIES` 与 `EXTENSIBLE_NAV_SLOTS` 的显式拆分（或从 `NAV_ENTRIES` 派生且保持行为不变）。
- [x] **Step 2**：`WorkbenchDirectoryPage`/Sidebar/移动端统一从动态 `navRegistry` 合并 core + installed extension nav；按 `moduleId`/capability 过滤；冲突策略（第三方不得占用 core id/path）测试。
- [x] **Step 3**：核心锁定页测试直接消费 `CORE_LOCKED_NAV_IDS` 单一事实源（避免文档/测试各写一份名单）；第三方 manifest 声明同 id/different path 时被拒绝并记录审计。
- [x] **Step 4**：运行 typecheck + client 测试 + 现有 workbenchWiring 测试。

**Acceptance**：默认工作台与当前一致（仅 core）；扩展安装后动态增加/移除导航且无需重新编译前端；核心页不可被覆盖。

### T8 Workbench Extension SDK / Host 与 UI 沙箱

**Files**
- Create: `packages/workbench-sdk/`（manifest 类型、validator、HostBridge RPC 协议、iframe 消息契约）
- Create: `app/src/extension/WorkbenchExtensionHost.ts`、`client/src/extension/ExtensionRuntime.tsx`
- Modify: `packages/plugin-sdk/src/plugin-sdk/core.ts`（仅导出兼容类型；或独立包避免侵入）
- Test: `app/tests/extension/workbenchExtension.test.ts`、`client/src/extension/__tests__/iframeBridge.test.ts`

- [x] **Step 1**：定义 `WorkbenchExtensionManifest` + 校验器：`manifestVersion`/id/version/moduleId（发布者命名空间）/group/nav（本地化 label/description）/ui（mode+apiVersion）/mcp/skills/capabilities/permissions/integrity；拒绝未知字段/核心覆盖/非法 URL；本地化与字段约束见 §10.2。
- [x] **Step 2**：实现 `WorkbenchExtensionHost`：安装清单扫描、依赖检查、capability grant fail-closed、生命周期（install/enable/load/unload）、MCP 子进程/技能注册协调、审计事件。
- [x] **Step 3**：前端实现 `ExtensionRuntime`：iframe/webview sandbox + postMessage RPC + 超时/崩溃隔离；Bridge 只暴露最小 API（callTool/listTools/getScopedConfig/openArtifact/navigate）；声明式 UI 模式支持 form/card/table。
- [x] **Step 4**：测试：iframe 无法访问宿主 `window`/store/凭据；RPC 版本不匹配返回结构化错误；扩展崩溃不影响工作台其他入口；卸载清理 nav/route/iframe/监听器。

**Acceptance**：可安装一个示例第三方扩展，其页面与 MCP 工具仅通过 HostBridge 工作；卸载干净；核心锁定页不可被替换。

### T9 MCP/插件与市场生命周期集成

**Files**
- Modify: `packages/plugins/src/plugins/utils/pluginCapabilities.ts`、`packages/plugins/src/plugins/PluginManager.ts`、`packages/mcp/src/mcp/MCPServerManager.ts`、`app/src/entrypoints/mcpReconnect.ts`
- Modify: `client/src/components/workbench/WorkbenchDirectoryPage.tsx`（已安装扩展/权限展示）
- Test: `app/tests/extension/extensionMarketplace.test.ts`

- [x] **Step 1**：定义扩展能力 grant（至少 `workbench.ui` / `mcp.client` / `tools` / `config` / `network` 等），安装时展示权限并 fail-closed；不破坏现有 `tools/config/events` 插件行为。
- [x] **Step 2**：扩展 manifest 中的 `mcp.servers` 交给 `McpServerManager` 管理：批准/指纹/启动/健康/退出清理/重启；工具注册走 `ToolRegistry` + `tool_search` + 风险分类。
- [x] **Step 3**：工作台增加“已安装扩展/权限/来源/版本”视图与禁用/卸载/更新入口；市场支持签名/审核/版本兼容/回滚审计。
- [x] **Step 4**：回归：第三方 MCP 工具调用走宿主权限/审批；卸载后无残留工具/进程/路由；MCP 清理失败/描述超预算按既有 issue 保护。

**Acceptance**：第三方扩展可独立于主应用发布/升级/卸载；MCP Server 可被 Liri/DSH 等宿主复用；权限变更/卸载后无残留。

### T10 试点迁移与度量

- **试点 A（推荐）**：`wb-evals` 或 `notebook-notes` 作为“第一方扩展化”样例，验证动态 nav/路由/iframe bridge/moduleId；
- **试点 B**：`office-doc` + `office-mcp` 作为“MCP + UI pack”样例，验证工具/资源/权限/路径/artifact；
- **度量**：默认前端/后端 bundle 不含扩展代码；扩展按需 chunk；默认工作台入口数不增加；核心页无第三方注入；MCP/插件进程正常清理；`bun run typecheck`、`lint:arch`、relevant tests 全绿。

---

## 12. 待确认决策补充

1. 第三方 UI 首期允许形态：仅 `declarative` + `iframe`，还是同步开放受审核的 `trusted` React SDK？
2. `wb-evals`、`notebook-notes`、`wb-liri`、`wb-buddy` 哪些先作为第一方扩展样板，而不是继续内置？
3. `wb-cron`/`wb-workflows`/`wb-autoreply` 是否全部留在宿主 optional 模块，还是允许第三方提供调度/触发器插件？建议执行/调度/审批留宿主，第三方只贡献节点/模板/连接器。
4. 第三方扩展是否能新增 workbench group，还是在固定组（如 `modules`/自定义 “扩展”）中追加？
5. 信任模型：允许无签名本地开发扩展，但生产市场要求签名/审核？permissions 是否需要用户逐项批准？
6. `knowledge` 是否降为可选第一方 pack（RAG/记忆耦合仍需宿主适配），还是继续核心模块？

> **R1 建议默认（未确认前按此实现，并在 T2/T3 收口前冻结）**：
> - 首批试点优先 `office-doc` + `office-mcp`，其次 `media-image`；
> - 普通安装默认 `office-doc` / `media-image` 为「已安装未启用」，`office-mail-calendar` / `media-video` / `media-audio` 默认未安装；`core`/`personal`/`coding` 默认不启用 office/media，`enterprise` 可选启用；
> - 本地 MCP 传输 stdio 起步，远程 provider 统一 Streamable HTTP；
> - `office-mcp`/`media-*-mcp` 先放 monorepo 独立 `packages/`，后续再评估独立发布；
> - 第三方 UI 首期仅开放 `declarative` + `iframe`，`trusted` 仅第一方/审核发布者；
> - 本地开发目录允许无签名但需显式开关，生产市场必须签名/审核。

---

## 13. 一句话总结

先拆 **依赖 + 静态 import + 能力包状态机**，再把 office/媒体执行层做成 **MCP Server**；工作台方面改为 **Kernel locked 控制面 + 动态 Workbench 扩展注册/沙箱 UI + MCP 能力扩展** 的双平面：**MCP 负责跨宿主执行，Workbench UI 扩展负责页面/导航（不能由 MCP 替代）**；第三方可以添加长尾模块，但不能替换会话/权限/凭据/安全/模型/扩展宿主等核心控制面。**MCP-first，不是 MCP-only；skill 做指南，不做执行层。**

---

## 14. 量化验收与测试矩阵（R1 增补）

### 14.1 验收门禁（数值/命令可复现）

| 指标 | 门禁 | 测量方式/证据 |
|---|---|---|
| core 入口静态依赖图 | 对 `@openliri/office` / `@openliri/tool-office` / `@openliri/tool-media` 的静态 import 边 = 0（仅允许 pack loader 内动态 import） | T0 边界测试 + `bun build --metafile` 依赖图；禁止用正则替代（动态导入盲区） |
| 默认启动加载 | 未启用 pack 时不加载 office/media 模块、不启动 MCP 子进程 | 启动模块清单/日志断言 + T0 基线对比 |
| 默认披露 token | 不高于 `.trae/architecture/tool-disclosure-baseline.json` 基线（默认档不回退） | `measure-tool-disclosure.ts` 输出 |
| 包边界与依赖 | `office-doc` 安装不引入 `imapflow`/`nodemailer`/`ical.js`；`tool-office` 不依赖 `@openliri/office` 的 mail/calendar 依赖 | `package.json` 依赖图检查 + 安装夹具 |
| 变体 bundle | `core`/`personal`/`coding` 变体的 metafile/模块清单不含领域实现；相对 T0 基线只降不增 | `variant-matrix` + bundle 分析脚本输出 JSON |
| 工具/进程清理 | MCP 崩溃、禁用/卸载 pack、应用退出后无残留工具/meta/子进程/timer/listener | 生命周期测试（含 `#2636` 类场景） |
| 历史兼容 | 旧 wire 名/别名/旧会话 artifact 引用在 pack 未加载时可解释（结构化错误/降级），不崩溃、不丢渲染 | 回放/契约测试 |

### 14.2 测试矩阵（最低覆盖）

- 后端：每个 MCP server 独立 stdio 冒烟（initialize → tools/list → tools/call → cancel/error/resources）+ MCP Inspector/第二宿主（DSH）client；
- pack：install/enable/load/unload 幂等与依赖顺序；`TOOL_PACK_*` kill-switch；load 失败回退 `enabled` 并重试；重复启用不重复注册；
- 降级：MCP 未安装/未启动/进程崩溃/超时/取消 vs 内置 fallback；结果带 `backend`，错误 `failureKind`/`retryable` 正确；
- 安全：第三方 manifest 覆盖核心 id/path 被拒并审计；未授权 capability fail-closed；凭据不入日志/描述/schema；不可信 description 截断与注入用例；
- 平台：Windows（大小写/反斜杠/中文/长路径）与 POSIX 路径测试；并发调用/卸载竞态。

---

## 15. 修订记录

| 版本/日期 | 变更 |
|---|---|
| R1 · 2026-12-30 | 评审修订：统一能力包四态模型与状态机（§3.2/§3.5/§5）；补 fallback 矩阵与双后端降级语义（§3.6）；明确 MCP 宿主侧投影、roots/artifact/取消/版本与跨宿主契约（§3.3/§3.4）；补第三方扩展本地化、moduleId 命名空间、进程信任模型/iframe/CSP/凭据/权限 taxonomy（§10.2/§10.4）；同步执行状态总表与 T7 现状（§1.3/§11）；新增量化验收与测试矩阵（§14）。 |


