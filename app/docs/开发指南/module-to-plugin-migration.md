# 模块到插件迁移指南

> **2026-12-15 更新（A6-4-5）**：旧的 `src/plugins/bundled/*Plugin.ts` 包装器轨道已清理（8 个包装类与 `BundledPluginManager` 硬编码条目已移除）。
> 内置模块现在统一经 `ModuleDefinition → UnifiedLifecycleDescriptor → BuiltinModulePluginAdapter → PluginHost` 路径进入统一宿主；第三方插件仍按 Plugin SDK 契约开发。

## 内置模块接入

1. 在 `app/src/modules/ModuleDefinitions.ts` 声明模块元数据、依赖与 `schedule`（调度声明单一事实源）；
2. 生命周期钩子只使用 A4 契约字段：`onReady` / `onDestroy` / `onDispose`（`onLoad` 不接线；兼容字段 `initialize`/`destroy` 不进入新契约）；
3. `BuiltinModulePluginAdapter`（`packages/plugins/src/plugins/core/BuiltinModulePluginAdapter.ts`）负责把统一描述符适配为 SDK `Plugin`；
4. 已切换批次模块通过 `BuiltinModuleLifecyclePort` 交给 `PluginHost.registerPluginFromSDK()` / `unregisterPluginFromSDK()` 执行；
5. 失败隔离口径：`onReady` / `onDestroy` 失败记录 warning 后继续，不阻断启动/注销；`PluginHost` 第三方插件 fail-fast 语义不变。

## 第三方插件

第三方插件按 SDK 清单（`plugin.json` / `createPlugin`）与 `PluginHost` 的 `registerPluginFromSDK`、目录扫描、签名信任、能力授权链路接入；不再向 `app/src/plugins/bundled/` 添加包装类。

## 验证

- 模块侧：`bun test tests/modules`、`bun test tests/plugins`；
- 门禁：`bun run typecheck`、`bun run lint:arch`、`bun run lint:package-independence`、`bun run lint:architecture-boundaries`、`bun run lint:startup-graph`、`bun run contract:golden`。

完整设计与实施记录见 `.trae/specs/a6-4-plugin-host-module-adapter-20261215.md`。
