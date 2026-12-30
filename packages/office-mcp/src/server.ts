/**
 * office-mcp stdio server（T3）。
 *
 * 独立冒烟：
 *   bun run packages/office-mcp/src/server.ts
 * 协议方法：initialize → tools/list → tools/call；resources/list/read；prompts/list/get。
 * 不依赖 Liri 进程内 app 模块，可被任意 MCP client（DSH/Inspector）调用。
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
  OFFICE_MCP_PROMPTS,
  OFFICE_MCP_RESOURCES,
  buildOfficePrompt,
  readOfficeResource,
} from './content';
import {
  executeOfficeMcpTool,
  getOfficeMcpToolDefinitions,
} from './tools';

export interface OfficeMcpServerOptions {
  workspaceRoot?: string;
}

export function createOfficeMcpServer(options: OfficeMcpServerOptions = {}) {
  const workspaceRoot =
    options.workspaceRoot ??
    process.env['OFFICE_MCP_WORKSPACE_ROOT'] ??
    process.cwd();

  const server = new McpServer(
    { name: 'openliri-office-mcp', version: '0.1.0' },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions:
        'Office/PDF document tools. Write artifacts to workspace paths and return path references; never inline base64. Host owns permissions, approvals, sandbox and workspace root.',
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getOfficeMcpToolDefinitions(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    executeOfficeMcpTool(
      request.params.name,
      (request.params.arguments ?? {}) as Record<string, unknown>,
      { workspaceRoot, signal: extra.signal }
    )
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [...OFFICE_MCP_RESOURCES],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const text = readOfficeResource(request.params.uri);
    if (text === null) {
      throw new Error(`Resource not found: ${request.params.uri}`);
    }
    return {
      contents: [
        {
          uri: request.params.uri,
          mimeType: 'application/json',
          text,
        },
      ],
    };
  });

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [...OFFICE_MCP_PROMPTS],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<
      string,
      string | undefined
    >;
    const text = buildOfficePrompt(request.params.name, args);
    if (text === null) {
      throw new Error(`Prompt not found: ${request.params.name}`);
    }
    return {
      description: OFFICE_MCP_PROMPTS.find(
        (p) => p.name === request.params.name
      )?.description,
      messages: [
        {
          role: 'user' as const,
          content: { type: 'text' as const, text },
        },
      ],
    };
  });

  return server;
}

export async function startOfficeMcpServer(
  options: OfficeMcpServerOptions = {}
): Promise<McpServer> {
  const server = createOfficeMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

if (import.meta.main) {
  startOfficeMcpServer().catch((error) => {
    // eslint-disable-next-line no-console
    console.error(
      '[office-mcp] failed to start:',
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  });
}
