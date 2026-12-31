# 工作台 MCP 拆分总览

> 对应方案：`.trae/specs/workbench-mcp-split-assessment-20261231.md`
> 契约事实源：`openliri/liri-mcp-contracts`

## 仓库与工具面

| 仓库 | 工具/入口 | Liri 侧接入 | 契约 kind |
|---|---|---|---|
| `openliri/liri-office-mcp` | office / mail-calendar MCP | 既有 office/mail-calendar 能力包桥接 | `office` |
| `openliri/liri-media-mcp` | image / video / audio 媒体 MCP | 既有 media 能力包桥接 | `media` |
| `openliri/liri-mcp-http` | `@openliri/mcp-http` Streamable HTTP 传输 | 各 MCP 仓库 HTTP 入口依赖 | `mcp-http` |
| `openliri/liri-browser-mcp` | `browser`、`browser_vision` | `browserMcpBridge`：MCP 优先 + 内置 `BrowserTool` / `BrowserVisionTool` fallback | `browser` |
| `openliri/liri-notebook-mcp` | `notebook_read`、`notebook_write_cell`、`notebook_convert`、`notebook_validate` | `notebookMcpBridge`：4 个 lazy proxy 工具；内置 `notebook` 保留 | `notebook` |
| `openliri/liri-evals-mcp` | `eval_list_suites`、`eval_validate_suite`、`eval_report`、`eval_ablation_plan`、`eval_run_suite`（宿主 allow flag） | `evalsMcpBridge`：4 只读 + 1 受控 run lazy proxy 工具 | `evals` |

所有 MCP 仓库均已发布 release tarball（office/media/notebook/mcp-http `v0.1.0`；browser/evals 含后续增强为 `v0.1.1`），并接入共享 reusable gate
`openliri/liri-mcp-contracts/.github/workflows/mcp-gate.yml`。

## Liri 启用策略（已固化）

三种消费模式，默认**未配置时回退内置 fallback**，不做隐式本地源码解析：

1. **开发模式（sibling checkout）**
   - 设置 `LIRI_MCP_DEV_ROOT=E:\PY\Documents\CODES`；
   - 再按需设置 `LIRI_<X>_MCP_AUTOSTART=true`；
   - 解析顺序：已安装 `@openliri/*-mcp` 包 → `LIRI_MCP_DEV_ROOT/<repo>/<entry>` → 未解析（回退内置并 warn）。
2. **发行模式（安装包）**
   - 安装对应 `@openliri/*-mcp` 包并设置 `LIRI_<X>_MCP_AUTOSTART=true`（或宿主 MCP 配置）；
   - 不依赖 sibling 仓库路径。
3. **外部/显式命令**
   - `LIRI_<X>_MCP_COMMAND` / `LIRI_<X>_MCP_ARGS` 直接覆盖（最高优先级）；
   - 适合测试、灰度、自定义部署。

可观测性：
- 启用时会打印 `MCP bridge <name> enabled` 日志（source=env-command/dev-root/installed-package、command/args、resolvedPath、devRootConfigured、forwardEnvKeys）；
- `LIRI_<X>_MCP_AUTOSTART=true` 但入口无法解析时输出 warn（含 resolutionSource/devRepo/devRoot hint）；
- office/media 能力包加载结果保留 `backend: 'mcp' | 'builtin'` 与 `degradedReason: 'mcp_unavailable'`。

## Liri 启用方式（env）

### Browser MCP

- `LIRI_BROWSER_MCP_COMMAND`：自定义启动命令（可选）
- `LIRI_BROWSER_MCP_ARGS`：JSON 数组或空白分隔参数（可选）
- `LIRI_BROWSER_MCP_AUTOSTART=true`：使用默认本地入口
- 宿主策略转发：
  - `BROWSER_MCP_WORKSPACE_ROOT`
  - `BROWSER_MCP_ARTIFACTS_DIR`（必须位于 workspace 内，否则 `workspace_escape`）
  - `BROWSER_ALLOWED_DOMAINS`、`BROWSER_ALLOW_PRIVATE`
  - `BROWSER_ALLOW_LOCAL_FILES`、`BROWSER_LOCAL_FILE_ROOTS`
  - `BROWSER_HEADLESS`、`BROWSER_TIMEOUT_MS`
- 未配置/连接失败：`browser` 与 `browser_vision` 回退内置工具
- `browser_vision` MCP 只返回截图 artifact 路径；宿主用 `analyzeImageBuffer` 完成视觉分析
- 未开放能力：profile 持久化、下载、上传（`acceptDownloads: false`）

### Notebook MCP

- `LIRI_NOTEBOOK_MCP_COMMAND` / `LIRI_NOTEBOOK_MCP_ARGS` / `LIRI_NOTEBOOK_MCP_AUTOSTART=true`
- `LIRI_MCP_DEV_ROOT`：可选显式开发根（指向包含 `liri-*-mcp` 克隆的目录）；`AUTOSTART` 在未安装 `@openliri/*-mcp` 包时仅通过该显式开发根解析，不再隐式回退 `packages/*`
- `NOTEBOOK_MCP_WORKSPACE_ROOT`
- 仅在配置后向 `ToolManager` 追加 4 个 proxy 工具；未连接返回 `env_unavailable`
- 内置多 action 的 `notebook` 工具（`NotebookToolAdapter`）保持不变

### Evals MCP

- `LIRI_EVALS_MCP_COMMAND` / `LIRI_EVALS_MCP_ARGS` / `LIRI_EVALS_MCP_AUTOSTART=true`
- `EVALS_MCP_WORKSPACE_ROOT`
- 4 个只读工具 + 1 个受控 `eval_run_suite`（仅当 `EVALS_MCP_ALLOW_RUN=true` 且宿主审批；运行 workspace 内 `.ts/.js/.mjs` runner，输出 `evals/runs/*.json`）；模型凭据仍由宿主提供

## DSH (DeepSeek Harness) MCP Host 接入

DSH 通过 `@deepseek-ai/dsh-mcp-client` 每个 server 一条配置项接入标准 MCP
（stdio / Streamable HTTP）。当前各 `liri-*-mcp` 仓库无需改造即可作为外部 MCP
server 接入；工具在 DSH 中命名为 `mcp__<serverName>__<tool>`。

示例（DSH YAML）：

```yaml
- id: mcp-openliri-office
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: liri_office
    transport: stdio
    command: bun
    args: ['run', '<repo>/liri-office-mcp/packages/office-mcp/src/server.ts']
    env:
      OFFICE_MCP_WORKSPACE_ROOT: '<workspace>'
```

DSH 兼容要点（依据 DSH `docs/subsystems/mcp.md` / `mcp-client/README.md`）：

- 支持 MCP tools、resources、server instructions、stdio 与 streamable-http；
- **不支持 MCP prompt templates**：`browser-task` / `notebook-workflow` 等 prompts 仅在支持 prompts 的宿主可见，DSH 侧忽略；
- 工具名自动加 `mcp__<serverName>__` 前缀；服务器内部工具名保持不变；
- 权限、审批、凭据、超时、重连、OAuth 由 DSH mcp-client/工具管线负责；
- `liri-evals-mcp` 的 `eval_run_suite` 在 DSH 侧仍只由 server 内部 `EVALS_MCP_ALLOW_RUN=true` 放行，DSH 审批策略应额外限制该工具调用；
- DSH 插件包（Cordis bundle）适配层已建仓：`openliri/liri-dsh-plugin`（`openliri-mcp`，`inject: [mcpManager]`，通过 `ctx.mcpManager.register(name, entry)` 注册各 MCP server；支持 stdio/streamable-http 配置校验、预设与 dispose 回滚）。

## 版本矩阵（当前）

| 仓库 | package version | Release/tag |
|---|---|---|
| `liri-office-mcp` | `0.1.0` | `v0.1.0-deps`（依赖 bundle） |
| `liri-media-mcp` | `0.1.0` | 初始发布 |
| `liri-mcp-http` | `0.1.0` | `v0.1.0` |
| `liri-notebook-mcp` | `0.1.0` | `v0.1.0` |
| `liri-browser-mcp` | `0.1.1` | `v0.1.1` |
| `liri-evals-mcp` | `0.1.1` | `v0.1.1` |
| `liri-dsh-plugin` | `0.1.0` | 未发 tag |
| `liri-mcp-contracts` | —（契约仓） | 以 commit 为准 |

版本不一致是有意保留（browser/evals 含后续增强）；发版前需同步更新本矩阵与 canonical hash。

### 依赖 bundle / vendor 刷新流程

```bash
# 1) 重新构建依赖 bundle
cd app && bun run scripts/build-mcp-deps-bundle.ts

# 2) 检查消费仓 vendor 是否漂移
bun app/scripts/sync-mcp-vendor-bundle.ts --bundle release/mcp-deps --repos-root ..

# 3) 更新消费仓 vendor（随后人工审阅并提交各仓库）
bun app/scripts/sync-mcp-vendor-bundle.ts --bundle release/mcp-deps --repos-root .. --write

# 版本 bump（dry-run 默认；--write 更新 package.json + release-matrix.json）
bun app/scripts/bump-mcp-versions.ts --version 0.2.0 --repo liri-dsh-plugin
bun app/scripts/bump-mcp-versions.ts --version 0.2.0 --repo liri-dsh-plugin --write

# 4) shared 契约清单同步/校验
bun app/scripts/verify-mcp-shared-manifest.ts --contracts ../liri-mcp-contracts
bun app/scripts/verify-mcp-shared-manifest.ts --contracts ../liri-mcp-contracts --write
```

- 当前门禁：`verify-contracts.ts` 的 `vendor-bundle.sha256.json` / `shared-files.sha256.json` + `mcp-cross-repo.yml` 的跨仓 shared hash 校验；
- 自动 PR 刷新 workflow：`.github/workflows/mcp-vendor-refresh.yml`（每周一/手动触发；需 `OPENLIRI_RELEASE_TOKEN` 具备 openliri 仓库写权限；无 token 时安全跳过）；
- 本地仍可按上述脚本执行“检查 → 更新 → 人工提交”。

## DSH 兼容层职责边界

| 层 | 位置 | 职责 |
|---|---|---|
| Liri 宿主兼容层 | `packages/dsh-compat` | 托管 Node/DSH 运行时、profile/bundle 管理、子进程监督、DSH Web 代理、能力桥接（dsh tools/skills/commands → Liri）；**不**在进程内实现 Cordis plugin / `mcpManager.register` |
| DSH 插件适配 bundle | `openliri/liri-dsh-plugin` | Cordis 插件 `openliri-mcp`：`inject: ['mcpManager']`，通过 `ctx.mcpManager.register` 在 DSH 内注册 OpenLiri MCP servers；负责 DSH bundle patch/locale/dispose |
| Liri MCP 桥接层 | `app/src/tools/packs/*McpBridge.ts` | Liri 宿主侧 MCP 优先/内置 fallback、工具适配、审批/风险元数据 |

门禁：`app/tests/mcp/dshCompatBoundary.test.ts` 断言 `packages/dsh-compat/src` 不 import `@deepseek-ai/cordis`、不调用 `mcpManager.register`、不引用 `liri-dsh-plugin`。

## Fallback 保留策略与退出条件（P2-1 评估基线）

当前阶段**不删除** Liri 内置 fallback 与领域包；以下为后续评估 legacy 的基线记录：

| 能力 | Liri fallback 路径 | 保留原因 | 后续退出/降级条件 |
|---|---|---|---|
| office | `office-doc` pack + `officePacks` fallback | 离线/未安装 MCP 时仍需文档编辑/转换；office 领域包是跨仓上游 | 连续发布周期真实 MCP E2E 稳定 + 用户可在离线模式明确使用内置；才评估标 legacy |
| media | `mediaPacks` image/video/audio builtin tools | 媒体处理需求高频，fallback 保证无 MCP 时可用 | 三子域 MCP E2E 稳定；保留离线 fallback 或迁移为单独本地 provider |
| mail-calendar | `mailCalendarMcpBridge` in-process host adapter + office-mail/calendar 内置 | in-process adapter 是当前主链，不依赖外部进程 | MCP 连接/凭据链路稳定且默认启用后，再评估 in-process adapter 是否仅保留 fallback |
| browser | `BrowserTool` / `BrowserVisionTool`（`packages/tool-browser`） | MCP 未启用时仍可操作浏览器；host 侧视觉分析仍依赖 `analyzeImageBuffer` | browser MCP E2E 稳定 + profile/download/upload 策略明确后，才评估移除或标 legacy |
| notebook | `NotebookToolAdapter`（多 action）+ `packages/notebook` | 与独立 `notebook-mcp` 的单文件工具面不同；现有多 action UI/状态依赖内置 adapter | 当独立 `notebook-mcp` 覆盖 create/open/addCell/export 等现有 action 或 UI 迁移完成后评估 |
| evals | `packages/evals` 现有评测引擎 | `eval_run_suite` 仅执行 workspace runner，模型调用/基线/凭据仍在宿主；内置引擎是当前主链 | 宿主审批/模型凭据与 evals MCP run 集成并通过一个发布周期后再评估 |

退出条件统一要求：

1. 至少一个发布周期真实 MCP-enabled E2E（含失败/降级/审批）持续绿；
2. 文档/默认配置明确说明 MCP 为默认或显式启用路径；
3. 不破坏离线可用性与用户数据迁移；
4. 删除前保留回滚开关与迁移说明。

## 安全边界

- MCP Server 不持有 Liri DB 直连、模型凭据、审批/沙箱权限；
- 路径操作限制在宿主注入的 workspace，越界返回 `workspace_escape`；
- 截图/导出只返回 artifact 路径，不内联 base64；
- 浏览器 URL/SSRF/会话策略继续由 `PlaywrightDriver` 承担，宿主策略通过 env 注入；
- 权限、审批、profile、凭据、沙箱仍归 Liri 宿主。

## 验证与门禁

```bash
# 单仓库契约校验（在各 MCP 仓库根目录）
bun ../liri-mcp-contracts/scripts/verify-contracts.ts --kind browser
bun ../liri-mcp-contracts/scripts/verify-contracts.ts --kind notebook
bun ../liri-mcp-contracts/scripts/verify-contracts.ts --kind evals

# Liri 侧 MCP 桥接测试
cd app && bun test tests/mcp/browserMcpBridge.test.ts tests/mcp/notebookMcpBridge.test.ts tests/mcp/evalsMcpBridge.test.ts
```

跨仓库自动集成 workflow：`.github/workflows/mcp-cross-repo.yml`
（手动触发、每日定时、相关路径变更触发；对 6 个仓库执行 install / typecheck / test / contracts / smoke）。


