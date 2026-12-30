# wb-media 官方 UI 扩展包（W5 过渡壳）

- 后端由 `media-image/video/audio` 能力包与 `media-mcp` 提供执行能力；本包是可安装的 iframe UI 壳。
- 重型画布/播放器迁移与 `DROP_MEDIA` 打包联动按灰度推进。
- 不持有凭据、不直接访问宿主 Store；卸载由 `.liri-pack` 生命周期统一清理。
