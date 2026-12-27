export type McpServerStatus = "disabled" | "connected" | "notConnected";

/**
 * 判定已安装 MCP 服务器的展示状态：
 * 禁用优先级最高（即使底层连接仍存在），启用时区分已连接/未连接。
 */
export function resolveMcpServerStatus(server: {
  enabled: boolean;
  connected?: boolean;
}): McpServerStatus {
  if (!server.enabled) return "disabled";
  if (server.connected) return "connected";
  return "notConnected";
}
