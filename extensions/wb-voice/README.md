# wb-voice 官方 UI 扩展包（W5 过渡壳）

- 后端由 `media-audio` 能力包（voice_input 等）与 `media-mcp` 提供执行能力；本包是 iframe 过渡入口。
- 语音采集/实时字幕等宿主能力后续通过 HostBridge 扩展；不在第三方 JS 中触碰宿主媒体权限。
- 不持有凭据、不直接访问宿主 Store；卸载由 `.liri-pack` 生命周期统一清理。
