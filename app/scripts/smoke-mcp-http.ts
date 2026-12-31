#!/usr/bin/env bun
/**
 * 独立 MCP Streamable HTTP Client 冒烟。
 *
 * 用法：
 *   MCP_HTTP_AUTH_TOKEN=... bun run scripts/smoke-mcp-http.ts http://127.0.0.1:3333/mcp
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const url = process.argv[2] ?? process.env['MCP_HTTP_URL'];
const token = process.env['MCP_HTTP_AUTH_TOKEN'];

if (!url) {
  process.stderr.write(
    'Usage: MCP_HTTP_AUTH_TOKEN=... bun run scripts/smoke-mcp-http.ts <url>\n'
  );
  process.exit(2);
}

const transport = new StreamableHTTPClientTransport(new URL(url), {
  requestInit: token
    ? { headers: { Authorization: `Bearer ${token}` } }
    : undefined,
});
const client = new Client({ name: 'liri-mcp-http-smoke', version: '1.0.0' });

try {
  await client.connect(transport);
  const tools = await client.listTools();
  if (tools.tools.length === 0) {
    throw new Error('tools/list returned empty');
  }
  const resources = await client.listResources().catch(() => ({ resources: [] }));
  const prompts = await client.listPrompts().catch(() => ({ prompts: [] }));
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        url,
        tools: tools.tools.map((tool) => tool.name),
        resources: resources.resources.map((item) => item.uri),
        prompts: prompts.prompts.map((prompt) => prompt.name),
      },
      null,
      2
    )}\n`
  );
} catch (error) {
  process.stderr.write(
    `[mcp-http-smoke] ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
  await transport.close().catch(() => undefined);
}
