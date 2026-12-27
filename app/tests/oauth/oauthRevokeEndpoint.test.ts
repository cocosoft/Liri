/**
 * OAuthClient 撤销端点解析回归（issue #390）
 */
import { describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthClient } from '@openliri/infra/oauth/services/OAuthClient';

async function withServer(
  run: (
    baseUrl: string,
    captured: Array<{ path: string; body: string }>
  ) => Promise<void>
): Promise<void> {
  const captured: Array<{ path: string; body: string }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      captured.push({
        path: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );
  try {
    const port = (server.address() as AddressInfo).port;
    await run(`http://127.0.0.1:${port}`, captured);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function config(tokenUrl: string, revocationUrl?: string) {
  return {
    authorizeUrl: tokenUrl.replace(/\/[^/]+$/, '/authorize'),
    tokenUrl,
    profileUrl: tokenUrl.replace(/\/[^/]+$/, '/user'),
    clientId: 'cid',
    clientSecret: 'sec',
    redirectUri: 'http://localhost/cb',
    ...(revocationUrl ? { revocationUrl } : {}),
  };
}

describe('OAuthClient 撤销端点解析（issue #390）', () => {
  it('/token 仍推导同源 /revoke', async () => {
    await withServer(async (base, captured) => {
      const client = new OAuthClient(config(`${base}/token`) as never);
      await client.revokeToken({ token: 't1', tokenTypeHint: 'access_token' });
      expect(captured).toHaveLength(1);
      expect(captured[0]!.path).toBe('/revoke');
      const params = new URLSearchParams(captured[0]!.body);
      expect(params.get('token')).toBe('t1');
    });
  });

  it('显式 revocationUrl 生效', async () => {
    await withServer(async (base, captured) => {
      const client = new OAuthClient(
        config(`${base}/access_token`, `${base}/custom-revoke`) as never
      );
      await client.revokeToken({ token: 't2', tokenTypeHint: 'access_token' });
      expect(captured).toHaveLength(1);
      expect(captured[0]!.path).toBe('/custom-revoke');
      const params = new URLSearchParams(captured[0]!.body);
      expect(params.get('token')).toBe('t2');
    });
  });

  it('无法推导撤销端点时抛 NO_REVOCATION_URL 且不发请求', async () => {
    await withServer(async (base, captured) => {
      const client = new OAuthClient(config(`${base}/access_token`) as never);
      await expect(
        client.revokeToken({ token: 't3', tokenTypeHint: 'access_token' })
      ).rejects.toThrow('Revocation endpoint not configured');
      expect(captured).toHaveLength(0);
    });
  });
});
