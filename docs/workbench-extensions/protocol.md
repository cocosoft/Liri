# Workbench Extension 协议与安全模型

## Manifest（`workbench-module.json`）

- `manifestVersion` 必须为 `1`；未知字段 fail-closed 拒绝。
- `moduleId` 必须带发布者命名空间（`ext.<publisher>.<name>`），禁止占用核心 `moduleId`。
- 导航使用本地化映射 `label/description: { default, zh, en }`（`default` 必填），
  旧 `labelKey` 仅保留给已登记的第一方兼容。
- `workbench.ui.mode` 支持 `iframe`/`webview`/`declarative`/`trusted`；
  `apiVersion` 当前仅 `1`；`trusted` 必须带 `integrity.signature` 与 `publisher`。
- `capabilities` 为闭合集合：`tools`/`config`/`events`/`workbench.ui`/`mcp.client`/
  `network`/`settings`；`permissions` 允许 `settings`、`fs:workspace-read`、
  `fs:workspace-write`、`network:<host>`（可选端口）。未知能力/权限拒绝安装。
- 规范化字节：`canonicalizeWorkbenchManifest()` 递归按键排序后的稳定 JSON，
  签名/摘要覆盖该字节串；生产市场强制签名，本地开发可显式开启未签名开发开关。

## 生命周期与授权

`install → grant(仅限 manifest 声明项) → enable → load → unload`

- 未声明/未授权的 capability/permission 不可 enable/load（fail-closed）。
- 更新扩展若 capability/permission 集合变化，清空旧授权并写 `reapprove` 审计。
- `load` 协调 `manifest.mcp.servers`：经 `McpServerManager` 批准/注册，卸载时移除并断连。
- 卸载清理工具、导航、MCP 子进程、hook 与缓存；核心锁定页不可被覆盖。

## UI 与 HostBridge

- 第三方 iframe `sandbox="allow-scripts"`（不授予 `allow-same-origin` /
  top-navigation）；独立 origin，CSP 模板 `buildExtensionCspHeader(origin)`
  限定 `script-src`/`connect-src`/`frame-src` 为扩展自身 origin，`object-src 'none'`。
- HostBridge 版本化 RPC：`listTools`/`callTool`/`getScopedConfig`/`openArtifact`/
  `navigate`；校验 `event.origin` 白名单、协议版本、消息 schema。
- capability token 绑定 `extensionId` + `sessionId`，含 `scopes`、`issuedAt`、
  `expiresAt`，可撤销；缺失/过期/作用域不匹配返回结构化错误
  `token_invalid`/`token_expired`/`token_scope`。
- 失败语义：RPC 超时/异常返回 `execution_failed`，不伪成功、不崩溃宿主。

## 已安装扩展视图

- 后端 `/v1/app/info` 返回 `extensions`（来源/版本/权限/状态）；
- 工作台目录页通过 `InstalledExtensionsPanel` 展示权限、版本并提供禁用/卸载/更新入口。
