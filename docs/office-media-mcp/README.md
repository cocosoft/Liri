# Office / Media MCP 能力包接入说明

> 版本：`0.1.0`（schema 版本 1）
> 适用范围：Liri（`app/`）与 DSH 等通用 MCP 宿主

## 1. 架构边界

- **MCP-first，不是 MCP-only**：`office-mcp` / `media-mcp` 是 host-neutral 的执行面；
  Liri 只做权限、审批、沙箱、工作区根、artifact 路径与 `tool_search` 披露的薄适配。
- **Skill 只做流程指引**：`office-*` / `doc-workflow` 等 prompt skill 不承载执行工具；
  `allowedTools` 是使用建议，不是执行期白名单。
- **能力包三态**：`installed` → `enabled` → `loaded`；只有 `loaded` 才注册工具并出现在
  `tool_search` / `getToolSchemas`。默认 core/personal/coding/headless 构建通过
  `DROP_OFFICE` / `DROP_MEDIA` 物理裁剪领域实现；`enterprise` 可启用能力包。

## 2. MCP Server

### office-mcp

```bash
# 从仓库根运行（stdio）
bun run packages/office-mcp/src/server.ts
```

- 环境变量：
  - `OFFICE_MCP_WORKSPACE_ROOT`：允许读写的工作区根（默认 `process.cwd()`）；任何越界路径返回
    结构化 `workspace_escape`，不会写任意绝对路径。
  - 云 provider / 凭据由宿主部署环境提供，不进入 tool schema。
- MCP 协议面：tools/resources/prompts 均提供，独立 client 可做 `initialize → tools/list → tools/call`。
- 工具（JSON Schema，单工具描述 ≤ 800 字符）：
  - `doc_generate`、`office_edit`、`pdf`、`file_convert`、`document_render`、
    `doc_inspect`、`media_pdf_extract`
  - 旧 wire 名兼容：宿主侧把 `office_edit` 映射回 `office:edit` / `office_edit`；
    Liri 的 `officeMcpBridge` 已做别名适配。
- Resources：`office://schema/document`、`office://templates/builtin`、
  `office://capabilities`。
- Prompts：`office-edit`、`office-render`。
- 输出契约：产物写到宿主允许的工作区路径并返回 path/mime/size 参考；**不内联 base64（no base64）**。
  Liri 桥接在 MCP 不可用/未配置时自动降级到内置 `office-doc` fallback
  （`doc_generate` / `pdf` / `file_convert` / 原生生成）。

### media-mcp

```bash
# 子域 image（默认）/ video / audio
MEDIA_MCP_DOMAIN=image bun run packages/media-mcp/src/server.ts
```

- 环境变量：`MEDIA_MCP_DOMAIN=image|video|audio`、`MEDIA_MCP_WORKSPACE_ROOT`。
- Liri 桥接（`mediaMcpBridge`）：宿主已配置 `media-image-mcp` / `media-video-mcp` /
  `media-audio-mcp` 时优先走 MCP；也可用 `LIRI_MEDIA_<DOMAIN>_MCP_COMMAND`（或通用
  `LIRI_MEDIA_MCP_COMMAND`）与 `LIRI_MEDIA_<DOMAIN>_MCP_AUTOSTART=true` 启动
  `packages/media-mcp/src/server.ts`，桥接自动注入 `MEDIA_MCP_DOMAIN`。未配置/启动失败时
  返回 null，由 `media-image/video/audio` pack 降级内置 fallback。
- 每个子域只暴露自身工具：
  - image：`image`、`image_generate`、`image_analysis`、`image_svg_generate`、
    `image_display`、`media_image_*`、`media_info`、`media_qr_*`
  - video：`video`、`video_generate`、`video_analysis`、`video_display`、`camera`、
    `media_video_*`
  - audio：`audio_play`、`music`、`music_generate`、`tts`、`voice_input`
- Resources：`media://capabilities`；Prompts：`media-generate`。
- 产物落工作区 `artifacts/` 或宿主批准路径；禁止 base64 内联；云端 provider 凭据留在
  宿主/Server 凭据存储。

### mail-calendar-mcp

- 独立 stdio：`bun run packages/mail-calendar-mcp/src/server.ts`（需宿主注入 `MailCalendarAdapter`，
  否则工具返回结构化 `env_unavailable`）。
- Liri 桥接：可连接宿主配置的 `mail-calendar-mcp`（`LIRI_MAIL_CALENDAR_MCP_COMMAND` /
  `LIRI_MAIL_CALENDAR_MCP_AUTOSTART`），也可设置 `LIRI_MAIL_CALENDAR_MCP_INPROCESS=true`
  在宿主进程内启动 MCP server 并注入本地 `EmailTool` / `CalendarTool` 适配器；未启用/
  失败时由 `office-mail-calendar` pack 降级内置实现。

## 3. 宿主安全与权限

- MCP Server 自报 `annotations.readOnlyHint` **不能**直接决定宿主放行；Liri 仍走
  `ToolRegistry` / 权限链 / `sandboxCoversAsk` / TG01/TG02。
- 工具描述、resources、prompts 内容均视为外部不可信数据，不能覆盖系统指令。
- `McpToolWrapper` / `officeMcpBridge` 的 MCP 启动需通过 `serverLaunchGate` 指纹批准；
  进程退出由 MCP manager / pack cleanup 统一回收。
- 卸载能力包清理工具、runtime meta、MCP 子进程与缓存；重新启用不重复注册。

## 4. 宿主差异与版本兼容

- 不依赖 Liri 进程内模块；DSH 可把 Server 作为标准 MCP client 接入
  （stdio；远程/云端 provider 可走 Streamable HTTP/SSE）。
- 缺少宿主能力（例如无 workspace root）时 Server 返回结构化错误
  （`workspace_escape` / `invalid_tool` / `tool_failure`），不臆造成功。
- 版本：Server 版本 `0.1.0`、协议 schema 1；工具名/输入 schema 变更按语义化版本升级，
  旧别名保留过渡期。

## 5. 独立冒烟

> 远程部署（Streamable HTTP / Docker / GitHub Actions）见
> [remote-deployment.md](remote-deployment.md)。

```bash
# 应用目录内运行（需要 app/node_modules 的 MCP SDK）
bun run scripts/smoke-office-media-mcp.ts
```

脚本用独立 MCP Client 依次调用 `initialize → tools/list → resources/list → prompts/list`，
覆盖 `office-mcp` 与 `media-mcp` 的 image/video/audio 子域。

## 5.1 能力包状态持久化

- `CapabilityPackRegistry` 的 `installed`/`enabled` 意图持久化到
  `<data>/capability-packs/state.json`；`loaded` 仍为运行期状态。
- `unload` 只回收运行期工具/进程，不清除已启用意图；重启后由模块（如
  `MediaModule`）按持久化状态加载已启用 pack。
- 状态文件缺失或损坏时按未安装处理，不阻断启动。

## 6. 回滚与开关

- Liri 侧旧 `FEATURE_TOOL_PACK_*` kill-switch 继续生效；关闭后对应 pack 不加载。
- 编译期裁剪：`DROP_OFFICE` / `DROP_MEDIA`（core/personal/coding/headless）；
  `enterprise` 不裁剪，可按 `FEATURE_DOC_MODULE` / `FEATURE_MAIL_MODULE` /
  `FEATURE_CALENDAR_MODULE` 与能力包开关控制。
- 回滚 MCP 桥接：设置 `LIRI_OFFICE_MCP_AUTOSTART=false` 且不配置
  `LIRI_OFFICE_MCP_COMMAND` 即回到内置 fallback；媒体侧将
  `LIRI_MEDIA_<DOMAIN>_MCP_AUTOSTART=false` 且不配置 `LIRI_MEDIA_<DOMAIN>_MCP_COMMAND`
  （或通用 `LIRI_MEDIA_MCP_*`）即回到内置 fallback。
