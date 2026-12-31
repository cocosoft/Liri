/**
 * Liri office pack 的 MCP 优先桥接（T3）。
 *
 * - 若宿主已配置/连接 `office-mcp`，或显式设置 `LIRI_OFFICE_MCP_COMMAND`（测试/灰度），
 *   则启动/复用 MCP 连接并把 MCP 工具适配为既有 wire 名（`office_edit` → `office:edit`）；
 * - 未配置/连接失败/超时 ⇒ 返回 null，由 officePack 降级到内置 fallback；
 * - 权限/审批/沙箱仍由宿主 ToolRegistry / 权限链决定（MCP 自报只读不直接放行）。
 */

import { existsSync } from 'node:fs';

import { McpToolWrapper } from '@openliri/mcp/McpToolWrapper';
import {
  resolveMcpServerEntry,
  warnMcpAutoStartUnresolved,
} from './mcpServerPath';
import type {
  SerializedTool,
  ScopedMcpServerConfig,
} from '@openliri/mcp/types';
import type { Tool } from '@openliri/infra/utils/toolContract';

export const OFFICE_MCP_SERVER_NAME = 'office-mcp';

const READ_ONLY_OFFICE_TOOLS = new Set([
  'document_render',
  'doc_inspect',
  'media_pdf_extract',
]);

const OFFICE_MCP_CANONICAL_NAMES: Readonly<Record<string, string>> = {
  office_edit: 'office:edit',
};

export interface OfficeMcpBridgeResult {
  tools: Tool[];
  cleanup?: () => Promise<void>;
}

function splitArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed))
      return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    // @ignore-catch — 非 JSON 时按空白切分
  }
  return raw.split(/\s+/u).filter(Boolean);
}

function defaultOfficeMcpConfig(): ScopedMcpServerConfig | null {
  const envCommand = process.env['LIRI_OFFICE_MCP_COMMAND']?.trim();
  const autoStart = process.env['LIRI_OFFICE_MCP_AUTOSTART'] === 'true';
  if (!envCommand && !autoStart) return null;

  const serverPath = resolveMcpServerEntry('@openliri/office-mcp/server', {
    repo: 'liri-office-mcp',
    entry: 'packages/office-mcp/src/server.ts',
  });
  const command = envCommand || 'bun';
  const envArgs = splitArgs(process.env['LIRI_OFFICE_MCP_ARGS']);
  const args =
    envArgs.length > 0
      ? envArgs
      : envCommand
        ? []
        : serverPath
          ? ['run', serverPath]
          : [];
  if (!envCommand && !serverPath) {
    warnMcpAutoStartUnresolved({
      bridge: 'office',
      packageSpecifier: '@openliri/office-mcp/server',
      envName: 'LIRI_OFFICE_MCP_AUTOSTART',
      devRepo: {
        repo: 'liri-office-mcp',
        entry: 'packages/office-mcp/src/server.ts',
      },
    });
    return null;
  }

  return {
    type: 'stdio',
    command,
    args,
    scope: 'user',
    env: {
      ...(process.env['OFFICE_MCP_WORKSPACE_ROOT']
        ? {
            OFFICE_MCP_WORKSPACE_ROOT: process.env['OFFICE_MCP_WORKSPACE_ROOT'],
          }
        : {}),
    },
  } as ScopedMcpServerConfig;
}

function createCanonicalAdapter(
  toolData: SerializedTool,
  getClient: () => unknown
): Tool {
  const wrapper = new McpToolWrapper(
    OFFICE_MCP_SERVER_NAME,
    toolData,
    getClient as never,
    () => true
  );
  const canonical = OFFICE_MCP_CANONICAL_NAMES[toolData.name] ?? toolData.name;
  const readOnly = READ_ONLY_OFFICE_TOOLS.has(canonical);
  const aliases = new Set<string>();
  if (canonical !== toolData.name) aliases.add(toolData.name);
  aliases.add(canonical.replace(/:/gu, '_'));
  for (const alias of wrapper.aliases ?? []) {
    if (alias !== canonical) aliases.add(alias);
  }

  const adapted = {
    name: canonical,
    description: wrapper.description,
    params: wrapper.params,
    aliases: [...aliases],
    inputJSONSchema: wrapper.inputJSONSchema,
    isMcp: true,
    mcpInfo: wrapper.mcpInfo,
    riskClass: readOnly ? 'read' : 'write',
    isEnabled: () => true,
    isReadOnly: () => readOnly,
    isDestructive: () => !readOnly,
    isConcurrencySafe: () => readOnly,
    execute: (input: unknown, context: unknown, onProgress?: unknown) =>
      wrapper.execute(input as never, context as never, onProgress),
    getInfo: () => {
      const info = wrapper.getInfo();
      return {
        ...info,
        name: canonical,
        readOnly,
        destructive: !readOnly,
        concurrencySafe: readOnly,
      };
    },
  };
  return adapted as unknown as Tool;
}

/**
 * 尝试以 MCP 方式加载 office 工具。
 *
 * @returns 成功时返回适配后的 Tool 列表与可选 cleanup；不可用/失败返回 null。
 */
export async function tryLoadOfficeMcpTools(): Promise<OfficeMcpBridgeResult | null> {
  try {
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { mcpConnectionManager } =
      await import('@openliri/mcp/MCPConnectionManager');
    const manager = getMCPServerManager();

    const configured = manager.getServer(OFFICE_MCP_SERVER_NAME)?.getConfig();
    let config: ScopedMcpServerConfig | null =
      (configured as ScopedMcpServerConfig | undefined) ??
      defaultOfficeMcpConfig();
    if (!config) return null;

    let client = mcpConnectionManager.getSdkClient(OFFICE_MCP_SERVER_NAME);
    let tools = mcpConnectionManager.getServerTools(OFFICE_MCP_SERVER_NAME);
    let cleanup: (() => Promise<void>) | undefined;

    if (!client) {
      const { approveMcpServerLaunch } =
        await import('@openliri/mcp/serverLaunchGate');
      const approved = approveMcpServerLaunch(
        OFFICE_MCP_SERVER_NAME,
        config,
        'builtin'
      );
      if (!approved) return null;
      const { reconnectMcpServerImpl } = await import('@openliri/mcp/client');
      const result = await reconnectMcpServerImpl(
        OFFICE_MCP_SERVER_NAME,
        config
      );
      if (result.connection.type !== 'connected') return null;
      client = result.connection.client;
      tools = result.tools;
      const connection = result.connection;
      cleanup = async () => {
        await connection.cleanup?.();
      };
    }

    if (!client || tools.length === 0) {
      await cleanup?.();
      return null;
    }

    const adapted = tools.map((toolData) =>
      createCanonicalAdapter(toolData, () => client)
    );
    return { tools: adapted, cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时 ⇒ 由调用方降级到内置 fallback
    return null;
  }
}
