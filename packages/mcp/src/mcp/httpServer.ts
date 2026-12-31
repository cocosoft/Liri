/**
 * 可部署的 MCP Streamable HTTP 传输层（T6/T4）。
 *
 * - 每个 MCP session 独立 transport + server 实例（stateful，内存会话表）；
 * - 鉴权：`Authorization: Bearer <MCP_HTTP_AUTH_TOKEN>`；
 * - 非 loopback 主机默认拒绝无 token 启动（fail-closed，需显式
 *   `MCP_HTTP_ALLOW_INSECURE=true`）；
 * - 提供 `GET /healthz` 探测；适合部署到 VPS / Render / Fly.io / Cloud Run 等。
 */

import { randomUUID } from 'node:crypto';
import {
  createServer as createNodeHttpServer,
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export interface McpServerLike {
  connect(transport: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface HttpMcpServerOptions {
  /** 服务标识（healthz / 日志） */
  name: string;
  /** 每次建立会话时创建独立的 MCP Server 实例 */
  createServer: () => McpServerLike;
  host?: string;
  port?: number;
  path?: string;
  authToken?: string;
  allowInsecure?: boolean;
  enableJsonResponse?: boolean;
}

export interface HttpMcpServerHandle {
  /** 完整 MCP endpoint（含 path） */
  url: string;
  /** origin（用于拼接 /healthz 等） */
  origin: string;
  host: string;
  port: number;
  path: string;
  close(): Promise<void>;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServerLike;
  cleanup: () => Promise<void>;
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: Record<string, unknown>
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function readAuthHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  return Array.isArray(raw) ? raw[0] : raw;
}

function resolveAuthToken(options: HttpMcpServerOptions): string | undefined {
  const explicit = options.authToken?.trim();
  if (explicit) return explicit;
  const fromEnv = process.env['MCP_HTTP_AUTH_TOKEN']?.trim();
  return fromEnv || undefined;
}

/**
 * 启动 Streamable HTTP MCP 服务。
 */
export async function startMcpHttpServer(
  options: HttpMcpServerOptions
): Promise<HttpMcpServerHandle> {
  const host =
    options.host ?? process.env['MCP_HTTP_HOST']?.trim() ?? '127.0.0.1';
  const port = options.port ?? 0;
  const rawPath = options.path ?? '/mcp';
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const authToken = resolveAuthToken(options);
  const allowInsecure =
    options.allowInsecure === true ||
    process.env['MCP_HTTP_ALLOW_INSECURE'] === 'true';

  if (!authToken && !isLoopbackHost(host) && !allowInsecure) {
    throw new Error(
      'MCP HTTP non-loopback host requires MCP_HTTP_AUTH_TOKEN (or explicit MCP_HTTP_ALLOW_INSECURE=true)'
    );
  }

  const sessions = new Map<string, SessionEntry>();

  const createSession = async () => {
    let transport!: StreamableHTTPServerTransport;
    const server = options.createServer();
    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      for (const [sid, entry] of sessions) {
        if (entry.transport === transport) sessions.delete(sid);
      }
      try {
        await transport.close();
      } catch {
        // @ignore-catch — 会话清理失败不覆盖主错误
      }
      try {
        await server.close();
      } catch {
        // @ignore-catch — 会话清理失败不覆盖主错误
      }
    };

    transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: options.enableJsonResponse ?? true,
      onsessioninitialized: (sid) => {
        sessions.set(sid, { transport, server, cleanup });
      },
      onsessionclosed: (sid) => {
        sessions.delete(sid);
      },
    });
    transport.onclose = () => {
      void cleanup();
    };
    await server.connect(transport);
    return { transport, server, cleanup };
  };

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    try {
      const url = new URL(
        req.url ?? '/',
        `http://${req.headers.host ?? 'localhost'}`
      );
      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(res, 200, {
          ok: true,
          service: options.name,
          sessions: sessions.size,
        });
        return;
      }
      if (url.pathname !== path) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      if (authToken && readAuthHeader(req) !== `Bearer ${authToken}`) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }

      const rawSession = req.headers['mcp-session-id'];
      const sessionId = Array.isArray(rawSession) ? rawSession[0] : rawSession;

      if (req.method === 'POST' && !sessionId) {
        const session = await createSession();
        await session.transport.handleRequest(req, res);
        if (!session.transport.sessionId) {
          await session.cleanup();
        }
        return;
      }

      if (!sessionId) {
        sendJson(res, 400, { error: 'session_id_required' });
        return;
      }
      const session = sessions.get(sessionId);
      if (!session) {
        sendJson(res, 404, { error: 'session_not_found' });
        return;
      }
      await session.transport.handleRequest(req, res);
    } catch (error) {
      // @ignore-catch — 已通过 sendJson(500) 返回结构化错误响应（HTTP 边界本地处理）
      sendJson(res, 500, {
        error: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const httpServer: NodeHttpServer = createNodeHttpServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      httpServer.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      httpServer.off('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(port, host);
  });

  const address = httpServer.address() as AddressInfo | null;
  const actualPort = address?.port ?? port;
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const origin = `http://${displayHost}:${actualPort}`;

  return {
    url: `${origin}${path}`,
    origin,
    host,
    port: actualPort,
    path,
    async close() {
      for (const [sid, entry] of [...sessions]) {
        sessions.delete(sid);
        await entry.cleanup();
      }
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        httpServer.closeAllConnections?.();
      });
    },
  };
}
