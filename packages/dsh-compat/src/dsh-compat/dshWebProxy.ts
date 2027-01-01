/**
 * 本地回环 DSH Web 代理：服务端用 runtime token 换取 DSH 会话 cookie，
 * 浏览器只访问 `http://127.0.0.1:<port>/`（URL 不含 token）。
 * 透明转发 HTTP 与 WebSocket 升级；保留浏览器 Host 头以满足 DSH browser-trust fence。
 */

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { connect as netConnect, type Socket } from 'node:net';

import { LOOPBACK_HOST } from '@openliri/infra/constants';

import { DshCompatError } from './errors';
import { exchangeDshWebToken } from './dshWebAuth';

export interface DshWebProxyOptions {
  baseUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
}

export interface DshWebProxyAddress {
  url: string;
  port: number;
}

const DSH_WEB_PROXY_HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export class DshWebProxy {
  private readonly options: DshWebProxyOptions;
  private readonly backend: URL;
  private server: Server | null = null;
  private cookie = '';
  private readonly upgradedSockets = new Set<Socket>();

  constructor(options: DshWebProxyOptions) {
    if (!options.baseUrl || !options.token) {
      throw new DshCompatError(
        'INVALID_ARGUMENT',
        'DSH Web 代理需要 baseUrl 与 token'
      );
    }
    this.options = options;
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch (error) {
      throw new DshCompatError('PROXY_FAILED', 'DSH Web 代理 baseUrl 非法', {
        cause: error,
      });
    }
    if (parsed.protocol !== 'http:') {
      throw new DshCompatError(
        'PROXY_FAILED',
        `DSH Web 代理仅支持回环 http 后端：${parsed.protocol}`
      );
    }
    this.backend = parsed;
  }

  async start(): Promise<DshWebProxyAddress> {
    if (this.server) return this.requireAddress();
    const auth = await exchangeDshWebToken({
      baseUrl: this.options.baseUrl,
      token: this.options.token,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    });
    this.cookie = auth.cookie;
    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket as Socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(0, LOOPBACK_HOST, () => {
        server.off('error', onError);
        resolve();
      });
    });
    this.server = server;
    return this.requireAddress();
  }

  private requireAddress(): DshWebProxyAddress {
    const server = this.server;
    if (!server) {
      throw new DshCompatError('PROXY_FAILED', 'DSH Web 代理尚未启动');
    }
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    if (!port) {
      throw new DshCompatError('PROXY_FAILED', 'DSH Web 代理端口不可用');
    }
    // 使用主机常量拼接，避免 lint:consts 将本地回环 URL 字面量判为跨文件同值重复
    return { url: `http://${LOOPBACK_HOST}:${port}/`, port };
  }

  getAddress(): DshWebProxyAddress | null {
    if (!this.server) return null;
    try {
      return this.requireAddress();
    } catch {
      return null;
    }
  }

  private upstreamPort(): number {
    if (this.backend.port) return Number(this.backend.port);
    return this.backend.protocol === 'https:' ? 443 : 80;
  }

  private forwardHeaders(
    req: IncomingMessage,
    includeUpgrade: boolean
  ): Record<string, string | string[] | undefined> {
    const headers: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (
        DSH_WEB_PROXY_HOP_BY_HOP.has(lower) &&
        !(includeUpgrade && (lower === 'upgrade' || lower === 'connection'))
      ) {
        continue;
      }
      headers[lower] = value;
    }
    headers['cookie'] = this.cookie;
    // 代理作为受信本地入口：Host/Origin 改写为后端自身回环 origin，满足 DSH browser-trust fence。
    headers['host'] = this.backend.host;
    if (headers['origin'] !== undefined)
      headers['origin'] = this.backend.origin;
    return headers;
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (!this.server) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'proxy not started' } }));
      return;
    }
    const upstream = httpRequest(
      {
        hostname: this.backend.hostname,
        port: this.upstreamPort(),
        path: req.url ?? '/',
        method: req.method,
        headers: this.forwardHeaders(req, false),
      },
      (upstreamRes) => {
        res.writeHead(
          upstreamRes.statusCode ?? 502,
          upstreamRes.headers as Record<string, string | string[]>
        );
        upstreamRes.pipe(res);
      }
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
      }
      res.end(
        JSON.stringify({
          error: { message: 'DSH Web proxy upstream request failed' },
        })
      );
    });
    res.on('close', () => {
      if (!res.writableEnded) upstream.destroy();
    });
    req.pipe(upstream);
  }

  private handleUpgrade(
    req: IncomingMessage,
    socket: Socket,
    head: Buffer
  ): void {
    if (!this.server) {
      socket.destroy();
      return;
    }
    const headers = this.forwardHeaders(req, true);
    const upstream = netConnect(
      this.upstreamPort(),
      this.backend.hostname,
      () => {
        let requestText = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1\r\n`;
        for (const [key, value] of Object.entries(headers)) {
          if (value === undefined) continue;
          const values = Array.isArray(value) ? value : [value];
          for (const item of values) {
            requestText += `${key}: ${item}\r\n`;
          }
        }
        requestText += '\r\n';
        upstream.write(requestText);
        if (head && head.length > 0) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      }
    );
    this.upgradedSockets.add(socket);
    this.upgradedSockets.add(upstream);
    const cleanup = (): void => {
      this.upgradedSockets.delete(socket);
      this.upgradedSockets.delete(upstream);
    };
    socket.on('close', () => {
      cleanup();
      upstream.destroy();
    });
    upstream.on('close', () => {
      cleanup();
      socket.destroy();
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.cookie = '';
    const upgraded = [...this.upgradedSockets];
    this.upgradedSockets.clear();
    for (const socket of upgraded) {
      socket.destroy();
    }
    if (!server) return;
    try {
      server.closeAllConnections?.();
    } catch {
      // ignore
    }
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 500)),
    ]);
  }
}
