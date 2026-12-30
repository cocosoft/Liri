/**
 * T9：扩展 MCP server 重连入口（供 host/CLI/健康检查复用）。
 */
import { getMCPServerManager } from '@openliri/mcp/MCPServerManager';
import { workbenchExtensionMcpCoordinator } from '../extension/WorkbenchExtensionMcp';

export async function reconnectExtensionMcpServers(
  extensionId: string
): Promise<{
  reconnected: string[];
  failed: Array<{ server: string; error: string }>;
}> {
  const manager = getMCPServerManager();
  const servers = workbenchExtensionMcpCoordinator.getOwnedServers(extensionId);
  const reconnected: string[] = [];
  const failed: Array<{ server: string; error: string }> = [];
  for (const server of servers) {
    try {
      await manager.reconnectServer(server);
      reconnected.push(server);
    } catch (error) {
      // @ignore-catch — 单 server 重连失败已结构化收集到 failed，不中断其余 server
      failed.push({
        server,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { reconnected, failed };
}
