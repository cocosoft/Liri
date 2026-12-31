# Office / Media MCP

Office / Media MCP Server 实现与跨宿主接入文档已迁移至独立仓库：

- Office 仓库：https://github.com/openliri/liri-office-mcp`n- Media 仓库：https://github.com/openliri/liri-media-mcp（media-mcp 独立仓库）`n- 共享传输层仓库：https://github.com/openliri/liri-mcp-http（`@openliri/mcp-http`）`n- 跨仓库契约与门禁：https://github.com/openliri/liri-mcp-contracts（工具契约快照 / vendor hash / reusable gate）
- 包：`mcp-http`、`office-mcp`、`media-mcp`、`mail-calendar-mcp`
- 协议与部署文档：见新仓库 `docs/office-media-mcp/README.md` 与 `remote-deployment.md`

Liri 宿主侧保留：

- `office-doc` / `media-image` / `media-video` / `media-audio` / `office-mail-calendar` 能力包与内置 fallback；
- `officeMcpBridge` / `mediaMcpBridge` / `mailCalendarMcpBridge` 薄适配；
- 权限、审批、凭据、工作区边界、工具治理与扩展 UI。

构建期裁剪：`DROP_OFFICE` / `DROP_MEDIA`。



