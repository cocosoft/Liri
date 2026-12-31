/**
 * T4：Liri media pack 的 MCP 优先桥接。
 *
 * - 按子域（image/video/audio）连接宿主配置的 `media-<domain>-mcp`；
 * - 也可通过显式环境变量（LIRI_MEDIA_<DOMAIN>_MCP_COMMAND / AUTOSTART）启动
 *   `@openliri/media-mcp` 的 HTTP/stdio server（通过 MEDIA_MCP_DOMAIN 选择子域）；
 * - 未配置/启动失败/不可用 ⇒ 返回 null，由 mediaPacks 降级到内置 fallback；
 * - 权限/审批/沙箱仍由宿主 ToolRegistry / 权限链决定。
 */
import type { Tool } from '@openliri/infra/utils/toolContract';
import {
  buildStdioMcpConfig,
  connectConfiguredMcpServer,
  createMcpToolAdapter,
  resolveConfiguredMcpConfig,
  type McpBridgeResult,
} from './mcpBridgeCommon';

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

export type MediaMcpBridgeResult = McpBridgeResult;

function defaultMediaMcpConfig(domain: MediaMcpDomain) {
  const prefix = `LIRI_MEDIA_${domain.toUpperCase()}_MCP_`;
  return buildStdioMcpConfig({
    bridge: 'media',
    packageSpecifier: '@openliri/media-mcp/server',
    devRepo: {
      repo: 'liri-media-mcp',
      entry: 'packages/media-mcp/src/server.ts',
    },
    commandEnvNames: [`${prefix}COMMAND`, 'LIRI_MEDIA_MCP_COMMAND'],
    argsEnvNames: [`${prefix}ARGS`, 'LIRI_MEDIA_MCP_ARGS'],
    autoStartEnvNames: [`${prefix}AUTOSTART`, 'LIRI_MEDIA_MCP_AUTOSTART'],
    forwardEnvNames: ['MEDIA_MCP_WORKSPACE_ROOT'],
    extraEnv: () => ({ MEDIA_MCP_DOMAIN: domain }),
  });
}

export async function tryLoadMediaMcpTools(
  domain: MediaMcpDomain
): Promise<MediaMcpBridgeResult | null> {
  try {
    const serverName = MEDIA_MCP_SERVER_NAMES[domain];
    const config = await resolveConfiguredMcpConfig(serverName, () =>
      defaultMediaMcpConfig(domain)
    );
    const connection = await connectConfiguredMcpServer(serverName, config);
    if (!connection) return null;
    const tools: Tool[] = connection.tools.map((toolData) =>
      createMcpToolAdapter(toolData, () => connection.client, {
        serverName,
        readOnlyTools: MEDIA_MCP_READ_ONLY_TOOLS,
      })
    );
    return { tools, cleanup: connection.cleanup };
  } catch {
    // @ignore-catch — MCP 不可用/启动失败/超时 ⇒ 由调用方降级内置 fallback
    return null;
  }
}
