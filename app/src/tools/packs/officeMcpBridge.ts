/**
 * Liri office pack 的 MCP 优先桥接（T3）。
 *
 * - 若宿主已配置/连接 `office-mcp`，或显式设置 `LIRI_OFFICE_MCP_COMMAND`（测试/灰度），
 *   则启动/复用 MCP 连接并把 MCP 工具适配为既有 wire 名（`office_edit` → `office:edit`）；
 * - 未配置/连接失败/超时 ⇒ 返回 null，由 officePack 降级到内置 fallback；
 * - 权限/审批/沙箱仍由宿主 ToolRegistry / 权限链决定（MCP 自报只读不直接放行）。
 */
import type { Tool } from '@openliri/infra/utils/toolContract';
import {
  buildStdioMcpConfig,
  connectConfiguredMcpServer,
  createMcpToolAdapter,
  resolveConfiguredMcpConfig,
  type McpBridgeResult,
} from './mcpBridgeCommon';

export const OFFICE_MCP_SERVER_NAME = 'office-mcp';

const READ_ONLY_OFFICE_TOOLS = new Set([
  'document_render',
  'doc_inspect',
  'media_pdf_extract',
]);

const OFFICE_MCP_CANONICAL_NAMES: Readonly<Record<string, string>> = {
  office_edit: 'office:edit',
};

export type OfficeMcpBridgeResult = McpBridgeResult;

function defaultOfficeMcpConfig() {
  return buildStdioMcpConfig({
    bridge: 'office',
    packageSpecifier: '@openliri/office-mcp/server',
    devRepo: {
      repo: 'liri-office-mcp',
      entry: 'packages/office-mcp/src/server.ts',
    },
    commandEnvNames: ['LIRI_OFFICE_MCP_COMMAND'],
    argsEnvNames: ['LIRI_OFFICE_MCP_ARGS'],
    autoStartEnvNames: ['LIRI_OFFICE_MCP_AUTOSTART'],
    forwardEnvNames: ['OFFICE_MCP_WORKSPACE_ROOT'],
  });
}

/**
 * 尝试以 MCP 方式加载 office 工具。
 *
 * @returns 成功时返回适配后的 Tool 列表与可选 cleanup；不可用/失败返回 null。
 */
export async function tryLoadOfficeMcpTools(): Promise<OfficeMcpBridgeResult | null> {
  try {
    const config = await resolveConfiguredMcpConfig(
      OFFICE_MCP_SERVER_NAME,
      defaultOfficeMcpConfig
    );
    const connection = await connectConfiguredMcpServer(
      OFFICE_MCP_SERVER_NAME,
      config
    );
    if (!connection) return null;
    const tools: Tool[] = connection.tools.map((toolData) =>
      createMcpToolAdapter(toolData, () => connection.client, {
        serverName: OFFICE_MCP_SERVER_NAME,
        canonicalNames: OFFICE_MCP_CANONICAL_NAMES,
        readOnlyTools: READ_ONLY_OFFICE_TOOLS,
        addCanonicalUnderscoreAlias: true,
      })
    );
    return { tools, cleanup: connection.cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时 ⇒ 由调用方降级到内置 fallback
    return null;
  }
}
