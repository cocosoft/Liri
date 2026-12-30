/**
 * media-mcp stdio server（T4）。
 *
 * 通过 `MEDIA_MCP_DOMAIN=image|video|audio`（默认 image）选择子域；
 * 独立冒烟：`bun run packages/media-mcp/src/server.ts`。
 */

import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import {
  MEDIA_MCP_PROMPTS,
  MEDIA_MCP_RESOURCES,
  buildMediaPrompt,
  readMediaResource,
} from './content';
import {
  MEDIA_MCP_DOMAINS,
  executeMediaMcpTool,
  getMediaMcpToolDefinitions,
  type MediaMcpDomain,
} from './tools';

export interface MediaMcpServerOptions {
  domain?: MediaMcpDomain;
  workspaceRoot?: string;
}

function resolveDomain(raw: string | undefined): MediaMcpDomain {
  const candidate = (raw ?? 'image').trim().toLowerCase();
  if ((MEDIA_MCP_DOMAINS as readonly string[]).includes(candidate)) {
    return candidate as MediaMcpDomain;
  }
  return 'image';
}

export function createMediaMcpServer(options: MediaMcpServerOptions = {}) {
  const domain =
    options.domain ?? resolveDomain(process.env['MEDIA_MCP_DOMAIN']);
  const workspaceRoot =
    options.workspaceRoot ??
    process.env['MEDIA_MCP_WORKSPACE_ROOT'] ??
    process.cwd();

  const server = new McpServer(
    { name: `openliri-media-${domain}-mcp`, version: '0.1.0' },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions:
        'Media image/video/audio tools. Write artifacts to workspace paths and return path references; never inline base64. Host owns permissions, approvals, credentials, and workspace root.',
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getMediaMcpToolDefinitions(domain),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    executeMediaMcpTool(
      request.params.name,
      (request.params.arguments ?? {}) as Record<string, unknown>,
      { workspaceRoot, signal: extra.signal }
    )
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [...MEDIA_MCP_RESOURCES],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const text = readMediaResource(request.params.uri);
    if (text === null)
      throw new Error(`Resource not found: ${request.params.uri}`);
    return {
      contents: [
        { uri: request.params.uri, mimeType: 'application/json', text },
      ],
    };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [...MEDIA_MCP_PROMPTS],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<
      string,
      string | undefined
    >;
    const text = buildMediaPrompt(request.params.name, args);
    if (text === null)
      throw new Error(`Prompt not found: ${request.params.name}`);
    return {
      description: MEDIA_MCP_PROMPTS.find((p) => p.name === request.params.name)
        ?.description,
      messages: [
        { role: 'user' as const, content: { type: 'text' as const, text } },
      ],
    };
  });

  return server;
}

export async function startMediaMcpServer(
  options: MediaMcpServerOptions = {}
): Promise<McpServer> {
  const server = createMediaMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}

if (import.meta.main) {
  startMediaMcpServer().catch((error) => {
    // eslint-disable-next-line no-console
    console.error(
      '[media-mcp] failed to start:',
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  });
}
