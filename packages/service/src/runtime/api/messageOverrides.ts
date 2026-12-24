// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 兼容入口：纯函数实现已下沉到 `session/storage/messageOverrides.ts`，
 * 使会话内核影子扫描/投影与新内核读取路径可复用同一覆盖实现（CS01 单一实现）。
 */
export * from "../../session/storage/messageOverrides";
