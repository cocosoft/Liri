# 工作台各模块 MCP 拆分评估与实施方案

> **状态**：✅ 首批拆分完成（B1–B3 独立仓库/契约/Liri 桥接/统一门禁已落地；深度 loader/run 接线见后续）
> **日期**：2026-12-31
> **基线**：
> - office / media / mail-calendar MCP 已落地并拆为独立仓库：`openliri/liri-office-mcp`、`openliri/liri-media-mcp`、`openliri/liri-mcp-http`；
> - 跨仓库契约与门禁已建立：`openliri/liri-mcp-contracts`；
> - 工作台扩展协议 R1 与能力包生命周期已落地。
> **关联**：`office-media-mcp-capability-packs-20261230.md`、`workbench-modules-mcp-extension-20261230.md`、`office-media-mcp-repo-split-20261231.md`。

---

## 1. 结论摘要

工作台当前 8 组入口中，**不应把所有模块都 MCP 化**。按“执行面能否脱离宿主控制面/状态事实源”判断：

| 分类 | 模块 | 处理结论 |
|---|---|---|
| **已 MCP 化** | `wb-office`、`wb-media`、`wb-tts`、`wb-image`、`wb-voice-test`（后端 `mail-calendar-mcp` 也已在 office 仓库） | 后端迁独立仓库；Liri 保留能力包 fallback 与薄桥接；UI 用官方扩展包 |
| **强烈建议下一步拆 MCP** | `wb-browser` | 浏览器驱动已是独立 `packages/tool-browser`（Playwright sidecar 形态），最适合作为下一个 `browser-mcp` 独立仓库/服务 |
| **具备条件、建议第二批** | `notebook-notes`、`wb-evals` | Notebook 数据模型与 evals 引擎已有独立包边界；优先把“执行/读写工具面”做 MCP，页面继续用 UI 扩展 |
| **条件性可拆工具面** | `knowledge`（只读/写入工具）、`wb-workflows`（节点/工作流执行器） | 生命周期/索引/审批/恢复必须留宿主；只评估把外部可复用执行工具投影为 MCP，不拆整个模块 |
| **明确不拆 MCP（宿主锁定）** | `projects`、`wb-agent`、`wb-council`、`wb-agent-advanced`、`wb-models`、`wb-skills`、`wb-mcp`、`wb-plugins`、`wb-terminal`、`wb-channels`、`wb-permissions`、`wb-apikeys`、`wb-oauth`、`wb-dashboard`、`wb-usage`、`wb-logs`、`wb-sandbox`、`wb-security`、`wb-bg`、`wb-files`、`wb-user`、`wb-help`、`wb-cron`、`wb-task-board`、`wb-autoreply`、`wb-liri`、`wb-buddy` | 会话/权限/审批/凭据/调度/数据事实源/控制面，留宿主；最多开放受控工具/模板/扩展槽 |

**推荐顺序**：

1. **`browser-mcp`**（`wb-browser` 后端）——最高优先级，独立仓库 `openliri/liri-browser-mcp`；
2. **`notebook-mcp`**（`notebook-notes` 工具面）——中等优先级，独立仓库或先 `packages/notebook-mcp` 验证；
3. **`evals-mcp`**（`wb-evals` 执行器）——中等优先级，先做 evaluator/runner 工具，不迁 UI；
4. **`knowledge-mcp`（仅检索/写入工具）**——条件性，需先冻结合约与存储端口；
5. 其余模块不进入 MCP 拆分队列，只考虑 UI 扩展或宿主内部瘦身。

---

## 2. 判定标准

一个模块适合拆 MCP，需要同时满足大部分条件：

1. **执行能力可 host-neutral**：能通过 MCP tools/resources/prompts 暴露，不依赖 Liri 会话循环、React Store、Electron/Tauri 窗口或内部单例；
2. **不持有控制面事实源**：不持有权限规则、审批队列、API Key/OAuth、模型路由、扩展宿主、数据库迁移、审计日志事实源；
3. **状态边界清晰**：需要持久化的状态可由宿主注入 storage/workspace 端口，或天然属于外部服务；
4. **产物契约清晰**：输出是 workspace artifact path / 结构化数据 / 副作用结果，适合跨宿主复用（DSH 等）；
5. **有独立测试与安全边界**：可独立单元测试、协议测试、冒烟；权限/审批仍能由宿主在工具调用前执行；
6. **有跨宿主复用价值**：外部宿主直接连接该 MCP Server 有意义，而不只是 Liri 内部实现细节。

不满足时，优先做“能力包 / 工具模块 / UI 扩展”，而不是 MCP。

---

## 3. 当前工作台模块逐项评估

### 3.1 modules 组

| 入口 | 现状 | 判定 | 说明 |
|---|---|---|---|
| `projects` | 项目/工作区/会话边界 | 不拆 | 工作区与路径权限是宿主安全边界；只开放 MCP 资源引用 |
| `notebook-notes` | `packages/notebook` 数据模型 + 页面 | **可拆（工具面）** | notebook/notes 的创建/读取/转换工具可做 `notebook-mcp`；笔记存储/索引/UI 留宿主，通过 storage 端口注入 |
| `wb-office` | office/doc/pdf/pack | 已 MCP | `office-mcp` 已独立仓库；Liri 保留领域 fallback、权限与扩展 UI |
| `wb-media` | image/video/audio pack | 已 MCP | `media-mcp` 独立仓库；三子域可独立部署 |
| `knowledge` | RAG/知识库/检索 | **条件性** | 检索/写入工具可做 `knowledge-mcp`（只读查询、文档导入）；索引、记忆注入、租户/存储/上下文装配必须留宿主 |

### 3.2 agent 组

| 入口 | 现状 | 判定 | 说明 |
|---|---|---|---|
| `wb-agent` | Agent 运行/任务 | 不拆 | Agent loop、工具策略、审批暂停/恢复在宿主实现 |
| `wb-council` | 多 Agent 协商 | 不拆 | 依赖会话与审批编排 |
| `wb-agent-advanced` | 高级 Agent 配置 | 不拆 | 控制面/策略配置 |
| `wb-evals` | 评测/消融/报告；已有官方 UI 扩展 `wb-evals` | **可拆（执行器）** | eval 数据模型/运行器适合 `evals-mcp`（suite 运行、报告生成、消融参数）；基线数据/模型调用/工作区由宿主或配置注入；UI 继续用扩展 |

### 3.3 automation 组

| 入口 | 现状 | 判定 | 说明 |
|---|---|---|---|
| `wb-cron` | 定时任务/持久化调度 | 不拆 | 跨重启调度、审批/恢复与提醒必须在宿主 |
| `wb-workflows` | 工作流引擎 | 条件性（后续） | 可评估只把“工作流执行/模板验证/节点运行”投影为 MCP，调度、恢复、状态存储留宿主；不建议作为首批 |
| `wb-task-board` | 任务事实源/看板 | 不拆 | 并发、持久化、会话归属在宿主 |
| `wb-autoreply` | 渠道预处理/自动回复 | 不拆 | 需要渠道会话与宿主策略 |

### 3.4 capability 组

| 入口 | 现状 | 判定 | 说明 |
|---|---|---|---|
| `wb-models` | 模型/供应商/路由 | 不拆 | 凭据与路由控制面 |
| `wb-skills` | 技能注册/注入 | 不拆 | 注入策略与生命周期宿主管理；技能文件可作为分发包 |
| `wb-mcp` / `wb-plugins` | 扩展宿主管理 | 不拆 | 管理面本身不可外包 |
| `wb-terminal` | shell/审批/沙箱 | 不拆 | 安全边界与命令策略 |
| `wb-browser` | Playwright 浏览器工具；当前 `packages/tool-browser` | **强烈可拆** | `browser-mcp` 独立 Server/仓库；窗口、用户配置、代理凭据、路径边界、审批与下载目录由宿主注入/治理；支持 remote CDP/本地浏览器两种传输 |

### 3.5 connect 组

`wb-channels`、`wb-permissions`、`wb-apikeys`、`wb-oauth` 全部 **不拆 MCP**：渠道框架/权限/凭据控制面属于宿主安全边界。渠道适配器可以插件化，但不是 MCP 工具面。

### 3.6 observability 组

`wb-dashboard`、`wb-usage`、`wb-logs`、`wb-sandbox`、`wb-security`、`wb-bg` 全部 **不拆 MCP**：观测、审计与安全控制面必须由宿主维护；最多开放只读 MCP resources（例如指标摘要）作为后续可选能力，不做执行面拆分。

### 3.7 content 组

| 入口 | 现状 | 判定 | 说明 |
|---|---|---|---|
| `wb-files` | 文件/路径/工作区 | 不拆 | PathGuard/工作区授权是安全边界 |
| `wb-voice-test` / `wb-tts` / `wb-image` | 媒体能力前端 | 已 MCP | 后端由 `media-mcp` 承载；UI 可继续走官方扩展包 |

### 3.8 personal 组

`wb-user`、`wb-help` 不拆；`wb-liri`、`wb-buddy` 属于宿主个人助手/交互壳，不拆 MCP；最多做 UI 扩展与工具外部化（若未来出现独立执行域，再单独评估）。

### 3.9 非工作台但已/可 MCP 的关联面

- mail / calendar：已由 `mail-calendar-mcp` 承载，在 `openliri/liri-office-mcp`；
- shared transport：`@openliri/mcp-http` 独立仓库；
- 上述新候选 MCP Server 必须复用同一模式：
  - Server 源码独立仓库/独立 workspace；
  - HTTP 传输复用 `openliri/liri-mcp-http`；
  - 工具名/schema 契约进入 `openliri/liri-mcp-contracts`；
  - Liri 侧只保留能力包桥接、权限/审批/凭据、fallback 与 UI。

---

## 4. 目标架构与仓库规划

### 4.1 新候选仓库（按优先级）

| 优先级 | 仓库 | Server | 首批工具（示例） | 宿主保留 |
|---|---|---|---|---|
| P1 | `openliri/liri-browser-mcp` | `browser-mcp` | `browser_navigate`、`browser_click`、`browser_type`、`browser_screenshot`、`browser_eval`（只读/受控） | 窗口、用户 profile、代理/凭据、审批、下载路径、sandbox |
| P2 | `openliri/liri-notebook-mcp` | `notebook-mcp` | `notebook_read`、`notebook_write_cell`、`notebook_convert`、`notebook_validate` | 存储根、索引、会话/工作区归属 |
| P2 | `openliri/liri-evals-mcp` | `evals-mcp` | `eval_list_suites`、`eval_run_suite`、`eval_report`、`eval_ablate` | 模型/密钥、基线事实源、工作区、审批 |
| P3 | `openliri/liri-knowledge-mcp` | `knowledge-mcp` | `knowledge_search`、`knowledge_import`（只读为先） | RAG 索引存储、记忆注入、租户边界、凭据 |
| 暂不拆 | — | — | cron/workflows/task-board/autoreply | 调度、恢复、审批、状态事实源 |

### 4.2 统一交付约束

- 所有新 MCP 仓库必须包含：独立 `typecheck`、`test`、stdio smoke、HTTP smoke、Dockerfile、CI、release workflow；
- HTTP 传输统一依赖 `@openliri/mcp-http`（通过 `vendor/mcp-http.tgz` 或发布包）；
- 工具契约纳入 `openliri/liri-mcp-contracts`，CI 调用 reusable `mcp-gate.yml`；
- 禁止导入 Liri `app/src` / `@modules/*`；不得把凭据写入源码/日志/工具 schema；
- 产物路径输出 artifact path，不内联 base64；越界返回结构化 `workspace_escape`；
- 所有执行仍需宿主 `ToolRegistry` + 审批/权限/sandbox；MCP 不能直接放行高风险操作。

---

## 5. 分阶段任务

### B0：方案确认与契约冻结

- [x] 确认首批只做 `browser-mcp`，还是同时启动 `notebook-mcp` / `evals-mcp`（首批执行 `browser-mcp`）；
- [x] 确认 `browser-mcp` 的部署形态：stdio + Streamable HTTP，默认复用宿主注入的本地 Playwright/Chrome/Edge；
- [x] 确认浏览器 profile/下载目录/凭据由宿主注入的端口契约（截图落宿主 workspace artifacts，profile/网络策略由宿主/驱动配置）；
- [x] 确认 `notebook-mcp` / `evals-mcp` 的仓库名与发布渠道：`openliri/liri-notebook-mcp`、`openliri/liri-evals-mcp`（沿用 `liri-*-mcp` + vendor/release 模式）。

**验收**：决策写入本文件执行记录，无未决安全边界项。

### B1：`browser-mcp` 拆分（P1）

- [x] 盘点 `packages/tool-browser` 的 BrowserTool/BrowserVisionTool/PlaywrightDriver 依赖，抽离 `app/src` 耦合（browser-mcp 直接复用 PlaywrightDriver，避免 app 层 tool-runtime/query 依赖）；
- [x] 在 `openliri/liri-browser-mcp` 建立独立仓库与 `packages/browser-mcp`；
- [x] 实现 MCP tools/resources/prompts + stdio/HTTP 入口；
- [x] 宿主侧 `browserMcpBridge`/能力包：`wrapBrowserToolWithMcpFallback` 接入 `createBrowserTool`，MCP 未配置/失败时回退内置 `BrowserTool`；`browser_vision` 暂保留内置完整视觉分析；
- [~] 浏览器 session/profile/下载/上传路径仅由宿主配置注入；PlaywrightDriver 已有 URL/SSRF/会话策略，`browser_vision` 已完成 MCP 截图 + 宿主视觉分析；更细的 profile/下载/上传端口待补；
- [x] 契约加入 `liri-mcp-contracts`（browser-mcp.json + kind browser 校验）。

**验收**：独立仓库 CI 通过；Liri 开关启用时可经 MCP 完成 navigate/screenshot/eval；MCP 不可用自动回退并标记 `backend/degradedReason`；安全测试覆盖越界下载/上传与危险脚本审批。

### B2：`notebook-mcp` 拆分（P2）

- [x] 盘点 `packages/notebook`、`notebook-notes` 存储与 UI 调用边界（以 workspace .ipynb 文件为边界，MCP 不直连 Liri DB）；
- [x] 形成 `notebook-mcp` 工具契约（notebook_read / write_cell / convert / validate + contracts/notebook-mcp.json）；
- [x] 通过宿主注入 workspace 根，禁止 Server 直接依赖 Liri DB；
- [x] 独立仓库、测试、冒烟、契约与 Liri 薄桥接（`notebookMcpBridge` + 4 个 lazy MCP proxy 工具，按 env 接入 `ToolManager` loader；未连接返回 `env_unavailable`）；
- [ ] UI 继续通过 Workbench Extension 消费，不因 MCP 化迁移页面。

**验收**：宿主外 notebook 文件可读/写/转换/校验；无 app 层导入；Liri fallback 回归通过。

### B3：`evals-mcp` 拆分（P2）

- [x] 盘点 `packages/evals` 的 suite 运行、报告、消融与外部命令依赖（evals-mcp 先做不执行命令/不调模型的套件管理/报告/消融规划面）；
- [x] 确定模型调用/凭据/工作区由宿主注入的端口（MCP 不持有模型凭据、不执行命令）；
- [x] 独立仓库 `liri-evals-mcp`，暴露低频/low-risk 查询、校验、报告与消融规划工具（run 由宿主后续受控接入）；Liri `evalsMcpBridge` 提供 4 个只读 lazy proxy 工具，按 env 接入 `ToolManager` loader；
- [x] 禁止在 Server 内硬编码凭据/执行任意命令（运行/模型调用留宿主）；已新增受控 `eval_run_suite`（需 `EVALS_MCP_ALLOW_RUN=true` + 宿主审批，仅运行 workspace 内 runner 并写 artifact）；
- [x] `wb-evals` UI 继续作为官方 UI 扩展（未改 UI）。

**验收**：独立 suite 冒烟通过；Liri 可经 MCP 执行只读报告查询与受控 run；回退/错误结构化。

### B4：`knowledge-mcp` 条件评估（P3，不默认启动）

- [ ] 仅先评估只读检索工具与文档导入工具；
- [ ] 确认 RAG 索引/embedding/租户/记忆注入留在宿主的边界；
- [ ] 若无明确跨宿主复用需求，则不做独立仓库，仅保留宿主内部工具。

### B5：统一收口

- [x] 所有新 MCP 仓库接入 `liri-mcp-contracts` reusable gate（browser/notebook/evals + 既有 office/media/mcp-http 全部通过）；
- [x] 每个新 MCP 仓库发布 `v0.1.0` release tarball（browser/notebook/evals；office/media/mcp-http 已有 release/vendor manifest）；
- [x] Liri 薄桥接/fallback 回归覆盖（browser proxy fallback、notebook/evals bridge 单测；权限/审批/沙箱仍留宿主）；
- [x] 更新工作台模块分类与方案文档（明确不拆 MCP 的宿主锁定模块）；

---

## 6. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 浏览器执行导致任意脚本/下载泄露 | 安全边界失守 | 宿主注入 profile/download 目录；脚本/文件/网络操作走审批与策略；MCP Server 不自行决定权限 |
| notebook/evals 仍需宿主存储/模型/工作区 | 跨仓库状态漂移 | 定义窄端口接口（storage/workspace/model caller），禁止 Server 直连宿主 DB |
| 拆分过细造成依赖矩阵复杂 | 维护成本上升 | 只做“有跨宿主复用价值且执行面清晰”的模块；统一 `mcp-http`/契约门禁/发布模板 |
| UI 被误当成 MCP 迁移 | 交互退化 | 明确 MCP = 执行面，页面继续用 Workbench UI extension；两者独立发版 |
| 跨仓库版本漂移 | 运行不兼容 | vendor sha256 校验 + `liri-mcp-contracts` + Liri 集成回归 + 定时跨仓库门禁 |

## 7. 本轮不执行的事项

- 不迁 `wb-browser`/`notebook-notes`/`wb-evals` 页面；页面保持现状或继续走官方 UI 扩展；
- 不改 `wb-cron`、`wb-workflows`、`wb-task-board`、`wb-autoreply` 的执行/调度/状态事实源；
- 不为 `knowledge`、`wb-liri`、`wb-buddy` 立即建仓库；
- 不改变现有 `office-mcp` / `media-mcp` / `mail-calendar-mcp` 的协议与工具名。

## 8. 执行记录

| 日期 | 任务 | 状态 | 提交 / 证据 |
|---|---|---|---|
| 2026-12-31 | B0/B1 启动 | Liri 接线已落地 | `openliri/liri-browser-mcp` `d7cbae6` / `4c2df0c`；`liri-mcp-contracts` `b71ad6a`；Liri `402549dee`（browser MCP 优先代理/fallback）；`browser_vision` 宿主分析代理/fallback + 3 测试 |
| 2026-12-31 | B1 browser-mcp | 进行中（独立仓库/桥接已落地） | `openliri/liri-browser-mcp` `d7cbae6`/`4c2df0c`；Liri `402549dee` |
| 2026-12-31 | B2 notebook-mcp | 已落地（含 loader 接入） | `openliri/liri-notebook-mcp` `66e97bc`；`liri-mcp-contracts` `c4fe587`；Liri `d35ade3ec` + lazy proxy 工具接入 `ToolManagerUtils`（2 测试） |
| 2026-12-31 | B3 evals-mcp | 已落地（含 loader/受控 run） | `openliri/liri-evals-mcp` `c5c29cc`；`liri-mcp-contracts` `377ef7b`；Liri `fb4f41f97`（4 只读 + 1 受控 run grant proxy，2 测试） |
| — | B4 knowledge-mcp 评估 | 待执行 | — |
| 2026-12-31 | B5 统一门禁/发布 | 已落地 | 本地 6 仓库矩阵全通过（mcp-http 2 pass、office 9 pass、media 5 pass、browser 6 pass、notebook 5 pass、evals 4 pass，typecheck/contracts/smoke 均通过）；6 类契约门禁全绿；`openliri/liri-browser-mcp`、`liri-notebook-mcp`、`liri-evals-mcp` 均发布 `v0.1.0`；Liri 桥接测试 4 pass + typecheck 通过；新增跨仓库定时/手动集成 workflow `.github/workflows/mcp-cross-repo.yml`；Liri 提交 `b7907ec81` |













