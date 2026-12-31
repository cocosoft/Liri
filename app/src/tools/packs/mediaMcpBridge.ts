/**
 * T4：Liri media pack 的 MCP 优先桥接。
 *
 * - 按子域（image/video/audio）连接宿主配置的 `media-<domain>-mcp`；
 * - 也可通过显式环境变量（LIRI_MEDIA_<DOMAIN>_MCP_COMMAND / AUTOSTART）启动
 *   `@openliri/media-mcp` 的 HTTP/stdio server（通过 MEDIA_MCP_DOMAIN 选择子域）；
 * - 未配置/启动失败/不可用 ⇒ 返回 null，由 mediaPacks 降级到内置 fallback；
 * - 权限/审批/沙箱仍由宿主 ToolRegistry / 权限链决定。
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

export type MediaMcpDomain = 'image' | 'video' | 'audio';

export const MEDIA_MCP_SERVER_NAMES: Readonly<Record<MediaMcpDomain, string>> =
  {
    image: 'media-image-mcp',
    video: 'media-video-mcp',
    audio: 'media-audio-mcp',
  };

const MEDIA_MCP_READ_ONLY_TOOLS = new Set([
  'image_analysis',
  'video_analysis',
  'image_display',
  'video_display',
  'media_info',
  'media_qr_decode',
]);

export interface MediaMcpBridgeResult {
  tools: Tool[];
  cleanup?: () => Promise<void>;
}

function splitArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    // @ignore-catch — 非 JSON 时按空白切分
  }
  return raw.split(/\s+/u).filter(Boolean);
}

function envName(domain: MediaMcpDomain, suffix: string): string {
  return `LIRI_MEDIA_${domain.toUpperCase()}_MCP_${suffix}`;
}

function defaultMediaMcpConfig(
  domain: MediaMcpDomain
): ScopedMcpServerConfig | null {
  const envCommand =
    process.env[envName(domain, 'COMMAND')]?.trim() ||
    process.env['LIRI_MEDIA_MCP_COMMAND']?.trim();
  const autoStart =
    process.env[envName(domain, 'AUTOSTART')] === 'true' ||
    process.env['LIRI_MEDIA_MCP_AUTOSTART'] === 'true';
  if (!envCommand && !autoStart) return null;

  const serverPath = resolveMcpServerEntry('@openliri/media-mcp/server', {
    repo: 'liri-media-mcp',
    entry: 'packages/media-mcp/src/server.ts',
  });
  const command = envCommand || 'bun';
  const envArgs = splitArgs(
    process.env[envName(domain, 'ARGS')] ?? process.env['LIRI_MEDIA_MCP_ARGS']
  );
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
      bridge: 'media',
      packageSpecifier: '@openliri/media-mcp/server',
      envName: 'LIRI_MEDIA_MCP_AUTOSTART',
      devRepo: {
        repo: 'liri-media-mcp',
        entry: 'packages/media-mcp/src/server.ts',
      },
    });
    return null;
  }
  const workspaceRoot =
    process.env[`MEDIA_MCP_WORKSPACE_ROOT`]?.trim() || undefined;
  return {
    type: 'stdio',
    command,
    args,
    scope: 'user',
    env: {
      MEDIA_MCP_DOMAIN: domain,
      ...(workspaceRoot ? { MEDIA_MCP_WORKSPACE_ROOT: workspaceRoot } : {}),
    },
  } as ScopedMcpServerConfig;
}

function createCanonicalAdapter(
  toolData: SerializedTool,
  serverName: string,
  getClient: () => unknown
): Tool {
  const wrapper = new McpToolWrapper(
    serverName,
    toolData,
    getClient as never,
    () => true
  );
  const readOnly = MEDIA_MCP_READ_ONLY_TOOLS.has(toolData.name);
  return {
    name: toolData.name,
    description: wrapper.description,
    params: wrapper.params,
    aliases: wrapper.aliases ?? [],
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
        name: toolData.name,
        readOnly,
        destructive: !readOnly,
        concurrencySafe: readOnly,
      };
    },
  } as unknown as Tool;
}

export async function tryLoadMediaMcpTools(
  domain: MediaMcpDomain
): Promise<MediaMcpBridgeResult | null> {
  try {
    const serverName = MEDIA_MCP_SERVER_NAMES[domain];
    const { getMCPServerManager } =
      await import('@openliri/mcp/MCPServerManager');
    const { mcpConnectionManager } =
      await import('@openliri/mcp/MCPConnectionManager');
    const manager = getMCPServerManager();
    const configured = manager.getServer(serverName)?.getConfig();
    const config: ScopedMcpServerConfig | null =
      (configured as ScopedMcpServerConfig | undefined) ??
      defaultMediaMcpConfig(domain);
    if (!config) return null;

    let client = mcpConnectionManager.getSdkClient(serverName);
    let tools = mcpConnectionManager.getServerTools(serverName);
    let cleanup: (() => Promise<void>) | undefined;

    if (!client) {
      const { approveMcpServerLaunch } =
        await import('@openliri/mcp/serverLaunchGate');
      const approved = approveMcpServerLaunch(serverName, config, 'builtin');
      if (!approved) return null;
      const { reconnectMcpServerImpl } = await import('@openliri/mcp/client');
      const result = await reconnectMcpServerImpl(serverName, config);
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
      createCanonicalAdapter(toolData, serverName, () => client)
    );
    return { tools: adapted, cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时 ⇒ 由调用方降级内置 fallback
    return null;
  }
}
