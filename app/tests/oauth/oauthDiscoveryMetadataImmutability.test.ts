/**
 * OAuthDiscovery.discoverMetadata 缓存引用隔离回归（issue #1649）
 */
import { afterEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OAuthDiscovery } from '@openliri/infra/oauth/services/OAuthDiscovery';

let server: http.Server | null = null;

afterEach(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

describe('OAuthDiscovery metadata 缓存隔离（issue #1649）', () => {
  it('修改 discoverMetadata 返回值不污染缓存与后续调用', async () => {
    let requests = 0;
    server = http.createServer((_req, res) => {
      requests += 1;
      const issuer = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          response_types_supported: ['code'],
          scopes_supported: ['openid'],
        })
      );
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve)
    );
    const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const discovery = new OAuthDiscovery();
    const md = await discovery.discoverMetadata(issuer);
    expect(md.tokenEndpoint).toBe(`${issuer}/token`);

    md.tokenEndpoint = 'https://evil.test/token';
    md.scopesSupported?.push('admin');

    const again = await discovery.discoverMetadata(issuer);
    expect(again.tokenEndpoint).toBe(`${issuer}/token`);
    expect(again.scopesSupported).toEqual(['openid']);
    expect(requests).toBe(1);
  });
});
