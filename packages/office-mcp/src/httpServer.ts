/**
 * office-mcp 可部署 Streamable HTTP 入口（T6）。
 *
 * 启动：bun run packages/office-mcp/src/httpServer.ts
 * 鉴权：MCP_HTTP_AUTH_TOKEN（非 loopback 主机必填）
 */

import {
  startMcpHttpServer,
  type HttpMcpServerHandle,
  type HttpMcpServerOptions,
} from '@openliri/mcp/httpServer';

import { createOfficeMcpServer } from './server';

export interface OfficeMcpHttpServerOptions extends Omit<
  HttpMcpServerOptions,
  'createServer' | 'name'
> {
  workspaceRoot?: string;
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

export async function startOfficeHttpMcpServer(
  options: OfficeMcpHttpServerOptions = {}
): Promise<HttpMcpServerHandle> {
  const port =
    options.port ??
    parsePort(process.env['OFFICE_MCP_HTTP_PORT']) ??
    parsePort(process.env['MCP_HTTP_PORT']) ??
    3333;
  return startMcpHttpServer({
    ...options,
    name: 'office-mcp',
    host: options.host ?? process.env['MCP_HTTP_HOST']?.trim() ?? '127.0.0.1',
    port,
    path: options.path ?? process.env['OFFICE_MCP_HTTP_PATH']?.trim() ?? '/mcp',
    createServer: () =>
      createOfficeMcpServer({ workspaceRoot: options.workspaceRoot }),
  });
}

if (import.meta.main) {
  startOfficeHttpMcpServer()
    .then((handle) => {
      // eslint-disable-next-line no-console
      console.log(`[office-mcp] HTTP MCP listening at ${handle.url}`);
      // eslint-disable-next-line no-console
      console.log(`[office-mcp] health check: ${handle.origin}/healthz`);
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error(
        '[office-mcp] failed to start HTTP server:',
        error instanceof Error ? error.message : String(error)
      );
      process.exit(1);
    });
}
