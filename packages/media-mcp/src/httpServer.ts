/**
 * media-mcp 可部署 Streamable HTTP 入口（T4/T6）。
 *
 * 启动：MEDIA_MCP_DOMAIN=image bun run packages/media-mcp/src/httpServer.ts
 * 鉴权：MCP_HTTP_AUTH_TOKEN（非 loopback 主机必填）
 */

import {
  startMcpHttpServer,
  type HttpMcpServerHandle,
  type HttpMcpServerOptions,
} from '@openliri/mcp/httpServer';

import { createMediaMcpServer } from './server';
import type { MediaMcpDomain } from './tools';

export interface MediaMcpHttpServerOptions extends Omit<
  HttpMcpServerOptions,
  'createServer' | 'name'
> {
  workspaceRoot?: string;
  domain?: MediaMcpDomain;
}

function parsePort(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

export async function startMediaHttpMcpServer(
  options: MediaMcpHttpServerOptions = {}
): Promise<HttpMcpServerHandle> {
  const port =
    options.port ??
    parsePort(process.env['MEDIA_MCP_HTTP_PORT']) ??
    parsePort(process.env['MCP_HTTP_PORT']) ??
    3334;
  return startMcpHttpServer({
    ...options,
    name: `media-${options.domain ?? process.env['MEDIA_MCP_DOMAIN'] ?? 'image'}-mcp`,
    host: options.host ?? process.env['MCP_HTTP_HOST']?.trim() ?? '127.0.0.1',
    port,
    path: options.path ?? process.env['MEDIA_MCP_HTTP_PATH']?.trim() ?? '/mcp',
    createServer: () =>
      createMediaMcpServer({
        domain: options.domain,
        workspaceRoot: options.workspaceRoot,
      }),
  });
}

if (import.meta.main) {
  startMediaHttpMcpServer()
    .then((handle) => {
      // eslint-disable-next-line no-console
      console.log(`[media-mcp] HTTP MCP listening at ${handle.url}`);
      // eslint-disable-next-line no-console
      console.log(`[media-mcp] health check: ${handle.origin}/healthz`);
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error(
        '[media-mcp] failed to start HTTP server:',
        error instanceof Error ? error.message : String(error)
      );
      process.exit(1);
    });
}
