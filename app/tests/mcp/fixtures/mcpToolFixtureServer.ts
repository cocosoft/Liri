/**
 * 最小真实 stdio MCP server（测试 fixture）。
 *
 * 用法：bun run fixture.ts <comma-separated-tool-names>
 * 每个工具接受任意 object 入参，返回 `{"ok":true,"tool":"<name>","args":...}` 文本。
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const toolNames = (process.argv[2] ?? 'echo')
  .split(',')
  .map((name) => name.trim())
  .filter(Boolean);

const server = new McpServer(
  { name: 'openliri-test-fixture-mcp', version: '0.1.0' },
  { instructions: 'Fixture MCP server for Liri bridge tests.' }
);

interface FixtureServer {
  registerTool(
    name: string,
    config: { description: string; inputSchema: Record<string, unknown> },
    handler: (args: unknown) => Promise<{
      content: Array<{ type: 'text'; text: string }>;
    }>
  ): void;
}

const fixtureServer = server as unknown as FixtureServer;
for (const toolName of toolNames) {
  fixtureServer.registerTool(
    toolName,
    {
      description: `Fixture tool ${toolName}`,
      inputSchema: { payload: z.unknown().optional() },
    },
    async (args) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: true,
            tool: toolName,
            args: args ?? {},
          }),
        },
      ],
    })
  );
}

await server.connect(new StdioServerTransport());
