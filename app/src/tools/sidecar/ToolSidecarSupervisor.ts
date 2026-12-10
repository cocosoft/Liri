/**
 * 2026-12-10（S5 期 4）—— 原址**转发**。实现已下沉 `@openliri/tool-runtime/sidecar/ToolSidecarSupervisor`。
 *
 * 侧车监督器（握手 / 心跳 / 崩溃结算 / 有界重启 / 停止）由工具运行时包承载；
 * app 的 LSP 侧车接线（`toolSidecarLifecycle`）与既有单测保留本路径，零改动。
 */
export * from '@openliri/tool-runtime/sidecar/ToolSidecarSupervisor';
