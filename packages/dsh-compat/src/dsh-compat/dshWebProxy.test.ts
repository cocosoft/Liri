import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { connect as netConnect } from 'node:net';

import { DshCompatError } from './errors';
import { DshWebProxy } from './dshWebProxy';

const backendServers: Server[] = [];
const backendUpgradedSockets: import('node:net').Socket[] = [];
const proxies: DshWebProxy[] = [];

afterEach(async () => {
  while (proxies.length > 0) {
    const proxy = proxies.pop();
    if (proxy) await proxy.stop();
  }
  while (backendUpgradedSockets.length > 0) {
    backendUpgradedSockets.pop()?.destroy();
  }
  while (backendServers.length > 0) {
    const server = backendServers.pop();
    if (!server) continue;
    server.closeAllConnections?.();
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 300)),
    ]);
  }
});

async function startFakeBackend(): Promise<{
  baseUrl: string;
  lastHeaders: IncomingHttpHeaders[];
}> {
  const lastHeaders: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    lastHeaders.push({ ...req.headers });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/' && url.searchParams.get('token') === 'good') {
      res.writeHead(303, {
        'Set-Cookie': 'dsh_session=abc123; Path=/; HttpOnly',
        Location: './',
      });
      res.end();
      return;
    }
    if (req.headers.cookie === 'dsh_session=abc123') {
      if (url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html>__DSH_BOOT__</html>');
        return;
      }
      if (url.pathname === '/api/echo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            host: req.headers.host ?? '',
            origin: req.headers.origin ?? '',
          })
        );
        return;
      }
    }
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('unauthorized');
  });
  server.on('upgrade', (req, socket) => {
    lastHeaders.push({ ...req.headers });
    backendUpgradedSockets.push(socket);
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'
    );
    socket.on('data', (chunk: Buffer) => socket.write(chunk));
  });
  backendServers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}`, lastHeaders };
}

describe('DshWebProxy', () => {
  test('hides token, injects backend cookie and rewrites host/origin', async () => {
    const { baseUrl, lastHeaders } = await startFakeBackend();
    const proxy = new DshWebProxy({ baseUrl, token: 'good' });
    proxies.push(proxy);
    const address = await proxy.start();
    expect(address.url).not.toContain('token=');
    expect(address.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u);

    const page = await fetch(address.url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('__DSH_BOOT__');

    const api = await fetch(`${address.url}api/echo`, {
      headers: { origin: 'http://127.0.0.1:9999' },
    });
    expect(api.status).toBe(200);
    const payload = (await api.json()) as {
      ok: boolean;
      host: string;
      origin: string;
    };
    expect(payload.ok).toBe(true);
    expect(payload.host).toBe(new URL(baseUrl).host);
    expect(payload.origin).toBe(new URL(baseUrl).origin);
    const apiRequestHeaders = lastHeaders[lastHeaders.length - 1]!;
    expect(apiRequestHeaders.cookie).toBe('dsh_session=abc123');
  });

  test('rejects invalid token and non-http backend', async () => {
    const { baseUrl } = await startFakeBackend();
    await expect(
      new DshWebProxy({ baseUrl, token: 'wrong' }).start()
    ).rejects.toThrow(DshCompatError);
    expect(
      () => new DshWebProxy({ baseUrl: 'https://127.0.0.1:1', token: 'good' })
    ).toThrow(DshCompatError);
  });

  test('forwards websocket upgrades with injected cookie', async () => {
    const { baseUrl, lastHeaders } = await startFakeBackend();
    const proxy = new DshWebProxy({ baseUrl, token: 'good' });
    proxies.push(proxy);
    const address = await proxy.start();
    const response = await new Promise<string>((resolve, reject) => {
      const socket = netConnect(address.port, '127.0.0.1', () => {
        socket.write(
          `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${address.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
        );
      });
      let data = '';
      let sentPing = false;
      const timer = setTimeout(
        () => reject(new Error('upgrade timeout')),
        3000
      );
      socket.on('data', (chunk: Buffer) => {
        data += chunk.toString('utf8');
        if (!sentPing && data.includes('101 Switching Protocols')) {
          sentPing = true;
          socket.write('ping');
        }
        if (data.includes('ping')) {
          clearTimeout(timer);
          socket.destroy();
          resolve(data);
        }
      });
      socket.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    expect(response).toContain('101 Switching Protocols');
    const upgradeHeaders = lastHeaders[lastHeaders.length - 1]!;
    expect(upgradeHeaders.cookie).toBe('dsh_session=abc123');
    expect(upgradeHeaders.host).toBe(new URL(baseUrl).host);
  });

  test('stop closes the proxy port', async () => {
    const { baseUrl } = await startFakeBackend();
    const proxy = new DshWebProxy({ baseUrl, token: 'good' });
    const address = await proxy.start();
    await proxy.stop();
    await expect(fetch(address.url)).rejects.toThrow();
  });
});
