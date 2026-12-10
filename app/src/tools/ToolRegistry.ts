/**
 * 2026-12-10（S5 期 5）—— 原址**转发**。实现已下沉 `@openliri/tool/ToolRegistry`。
 *
 * 工具注册表 / 统一执行入口 / 参数名解析由工具域包承载；app 内的相对引用
 * （`./ToolRegistry`、`../ToolRegistry`）与 `@modules/tools` 桶出口保持不变。
 */
export * from '@openliri/tool/ToolRegistry';
