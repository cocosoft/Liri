/**
 * W4：mail-calendar-mcp stdio server。
 *
 * 独立冒烟：bun run packages/mail-calendar-mcp/src/server.ts
 * 协议：initialize → tools/list → tools/call；resources/list/read；prompts/list/get。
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
  MAIL_CALENDAR_MCP_PROMPTS,
  MAIL_CALENDAR_MCP_RESOURCES,
  buildMailCalendarPrompt,
  readMailCalendarResource,
} from './content';
import {
  executeMailCalendarTool,
  getMailCalendarMcpToolDefinitions,
  type MailCalendarAdapter,
} from './tools';

export interface MailCalendarMcpServerOptions {
  workspaceRoot?: string;
  adapter?: MailCalendarAdapter;
}

export function createMailCalendarMcpServer(
  options: MailCalendarMcpServerOptions = {}
) {
  const workspaceRoot =
    options.workspaceRoot ??
    process.env['MAIL_CALENDAR_MCP_WORKSPACE_ROOT'] ??
    process.cwd();

  const server = new McpServer(
    { name: 'openliri-mail-calendar-mcp', version: '0.1.0' },
    {
      capabilities: { tools: {}, resources: {}, prompts: {} },
      instructions:
        'Mail/Calendar tools. Host owns permissions, approvals, sandbox, credentials and workspace roots; missing backend returns structured env_unavailable.',
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getMailCalendarMcpToolDefinitions(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    executeMailCalendarTool(
      request.params.name,
      (request.params.arguments ?? {}) as Record<string, unknown>,
      { workspaceRoot, adapter: options.adapter, signal: extra.signal }
    )
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [...MAIL_CALENDAR_MCP_RESOURCES],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const text = readMailCalendarResource(request.params.uri);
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
    prompts: [...MAIL_CALENDAR_MCP_PROMPTS],
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const args = (request.params.arguments ?? {}) as Record<
      string,
      string | undefined
    >;
    const text = buildMailCalendarPrompt(request.params.name, args);
    if (text === null) {
      throw new Error(`Prompt not found: ${request.params.name}`);
    }
    return {
      description: MAIL_CALENDAR_MCP_PROMPTS.find(
        (prompt) => prompt.name === request.params.name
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

export async function startMailCalendarMcpServer(
  options: MailCalendarMcpServerOptions = {}
): Promise<McpServer> {
  const server = createMailCalendarMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

if (import.meta.main) {
  startMailCalendarMcpServer().catch((error) => {
    // eslint-disable-next-line no-console
    console.error(
      '[mail-calendar-mcp] failed to start:',
      error instanceof Error ? error.message : String(error)
    );
    process.exit(1);
  });
}
