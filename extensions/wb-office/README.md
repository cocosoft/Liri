# wb-office 官方 UI 扩展包（W5 过渡壳）

- 后端由 `office-doc` / `office-mcp` 提供执行能力；本包是可安装的 iframe UI 壳/占位入口。
- 重型文档编辑器（CodeMirror/PDF 渲染等）仍在主包内置，按 `DROP_OFFICE` 裁剪与灰度策略逐步迁出。
- 不持有凭据、不直接访问宿主 Store；卸载由 `.liri-pack` 生命周期统一清理。
