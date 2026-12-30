# wb-tts 官方 UI 扩展包（W5）

- 低耦合页面优先迁移样板：iframe 静态 UI + HostBridge `listTools` 发现媒体音频工具。
- 后端执行仍由 `media-audio` 能力包 / `media-mcp` 承担；本扩展不持有凭据、不直接访问宿主 Store。
- 安装/卸载走 `.liri-pack` 校验与 `WorkbenchExtensionHost` fail-closed 授权链路。
