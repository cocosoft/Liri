# Workbench 扩展试点与度量（T10）

## 试点：`wb-evals`（`@openliri/workbench-ext-evals`）

- manifest：`packages/workbench-ext-evals/workbench.manifest.json`
- 通过 `@openliri/workbench-sdk` 校验（未知字段拒绝、核心 moduleId 拒绝、声明式 UI）；
- 生命周期：`install → grant(workbench.ui) → enable → load → unload`，未授权时 fail-closed；
- 扩展包不在 `app/src/main.ts` 等默认启动入口静态 import；仅安装/打开后由
  `WorkbenchExtensionHost` 按需加载；
- 导航通过 `ExtensionNavRegistry` 追加，核心锁定页（`CORE_LOCKED_NAV_IDS`）不可覆盖。

## 度量口径

| 指标 | 口径/命令 | 目标 |
|---|---|---|
| 启动静态图 | `bun run lint:startup-graph` | 不因扩展增加 eager 模块 |
| 领域包基线 | `bun run scripts/measure-domain-pack-size.ts`（`--features=DROP_OFFICE --features=DROP_MEDIA`） | core/personal/coding/headless 不打包完整 office/media 运行时 |
| 工具披露预算 | `bun run measure:tool-disclosure` | 默认披露面只减不增（T5 已将 `skill` 纳入并更新基线） |
| MCP 冒烟 | `bun run scripts/smoke-office-media-mcp.ts` | office + media(image/video/audio) tools/resources/prompts 可列 |
| 扩展安全 | `bun test tests/extension/` + client `iframeBridge` 测试 | origin/version/权限 fail-closed；卸载清理 |
| 类型/架构 | `bun run typecheck`、`bun run lint:arch`、`bun run lint:infra` | 无新增违规 |

## 如实边界

- 当前构建变体已声明 `DROP_OFFICE`/`DROP_MEDIA` 并传入构建脚本，但
  `tool-workspace`（FileRead）与 `tool-code`（notebook）仍静态引用 `@openliri/tool-office`
  的共享模型/转换辅助代码，需后续拆分包边界；`lint:arch` 存在仓库既有基线违规，
  不属于本方案新增。
- 第三方 Workbench UI 首期仅开放 `iframe`（sandbox 无 `allow-same-origin`）与
  `declarative`；受信任 React SDK 仍留待后续受审核通道。
