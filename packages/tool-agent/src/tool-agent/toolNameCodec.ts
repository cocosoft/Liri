/**
 * 2026-12-10（S5 期 5）—— 原址**转发**。实现已下沉 `@openliri/tool-base/utils/toolNameCodec`。
 *
 * 为什么下沉：`packages/tool` 的 ToolRegistry / toolDefinitions 需要该 codec，而
 * `packages/tool-agent` 又要依赖 `packages/tool` 的注册表 ⇒ codec 留在此处会形成
 * `tool ⇄ tool-agent` 包级环。codec 是纯函数（零运行时 import），归入更底层的 tool-base
 * 即可同时满足两端。外部既有 `@openliri/tool-agent/toolNameCodec` 子路径继续可用。
 */
export * from '@openliri/tool-base/utils/toolNameCodec';
