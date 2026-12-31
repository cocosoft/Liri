import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type Server } from 'node:http';

import { DshCompatError } from './errors';
import { exchangeDshWebToken, fetchDshWebPage } from './dshWebAuth';

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (!server) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function startFakeDshWeb(options?: {
  omitCookie?: boolean;
}): Promise<{ baseUrl: string }> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/' && url.searchParams.get('token') === 'good') {
      res.writeHead(options?.omitCookie ? 200 : 303, {
        ...(options?.omitCookie
          ? {}
          : { 'Set-Cookie': 'dsh_session=abc123; Path=/; HttpOnly' }),
        Location: './',
      });
      res.end();
      return;
    }
    if (url.pathname === '/' && req.headers.cookie === 'dsh_session=abc123') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html>__DSH_BOOT__</html>');
      return;
    }
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('unauthorized');
  });
  servers.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { baseUrl: `http://127.0.0.1:${port}` };
}

describe('dshWebAuth', () => {
  test('exchanges token for cookie and fetches authenticated page', async () => {
    const { baseUrl } = await startFakeDshWeb();
    const auth = await exchangeDshWebToken({ baseUrl, token: 'good' });
    expect(auth.status).toBe(303);
    expect(auth.cookie).toBe('dsh_session=abc123');
    expect(auth.setCookieHeaders[0]).toContain('HttpOnly');
    const page = await fetchDshWebPage({ baseUrl, cookie: auth.cookie });
    expect(page.status).toBe(200);
    expect(page.html).toContain('__DSH_BOOT__');
  });

  test('rejects invalid token and missing cookie', async () => {
    const { baseUrl } = await startFakeDshWeb();
    let caught: unknown;
    try {
      await exchangeDshWebToken({ baseUrl, token: 'bad' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DshCompatError);
    expect((caught as DshCompatError).code).toBe('BRIDGE_FAILED');
    expect(String((caught as DshCompatError).message)).toContain('401');

    const noCookie = await startFakeDshWeb({ omitCookie: true });
    let noCookieError: unknown;
    try {
      await exchangeDshWebToken({ baseUrl: noCookie.baseUrl, token: 'good' });
    } catch (error) {
      noCookieError = error;
    }
    expect(noCookieError).toBeInstanceOf(DshCompatError);
    expect((noCookieError as DshCompatError).code).toBe('BRIDGE_FAILED');
  });
});
