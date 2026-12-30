# wb-evals 官方 UI 扩展包（W3 试点）

- `workbench.manifest.json`：`manifestVersion: 1`，`moduleId: ext.openliri.wb-evals`，声明 `workbench.ui` 能力，iframe 模式入口 `/ui/index.html`。
- `ui/index.html`：纯静态页面，只通过 HostBridge postMessage 调用 `theme.get`；不读取宿主 Store / localStorage / 凭据。
- 通过 `validateLiriPackLayout()` 校验并按 `.liri-pack` 布局由 `ExtensionMarketplace.installPack()` 安装；经 `WorkbenchExtensionHost` 授权 `workbench.ui` 后 enable/load，unload 清理。
- UI 不可信：宿主必须以独立 origin + `sandbox="allow-scripts"` + CSP 托管该静态资源；本试点不包含 MCP 进程。
