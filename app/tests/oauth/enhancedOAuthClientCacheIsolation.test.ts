/**
 * EnhancedOAuthClient 多实例缓存键隔离回归（issue #612）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { EnhancedOAuthClient } from '@openliri/infra/oauth/services/EnhancedOAuthClient';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';

let root: string;
let base = '';
let server: http.Server;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

function metadata(tokenEndpoint: string) {
  return {
    issuer: 'https://issuer.test',
    authorizationEndpoint: 'https://issuer.test/authorize',
    tokenEndpoint,
    responseTypesSupported: ['code'],
    subjectTypesSupported: ['public'],
    idTokenSigningAlgValuesSupported: ['RS256'],
    codeChallengeMethodsSupported: ['S256'],
  } as never;
}

function makeClient(
  label: string,
  issuer: string,
  clientId: string
): EnhancedOAuthClient {
  return new EnhancedOAuthClient({
    issuer,
    clientId,
    redirectUri: `https://${label}.test/cb`,
    metadata: metadata(`${base}/${label}/token`),
  });
}

beforeEach(async () => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-enhanced-cache-'));
  setUserDataDirOverride(root);
  TokenManager.getInstance().clearAllTokens();
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'should_not_refresh' }));
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', resolve)
  );
  const port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  TokenManager.getInstance().clearAllTokens();
  setUserDataDirOverride(null);
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

async function seedClients() {
  const clientA = makeClient('a', 'https://a.test', 'ca');
  const clientB = makeClient('b', 'https://b.test', 'cb');
  await clientA.initialize();
  await clientB.initialize();
  const expiresAt = Date.now() + 60 * 60 * 1000;
  await clientA.cacheToken({
    accessToken: 'token-a',
    refreshToken: 'ra',
    expiresAt,
  });
  await clientB.cacheToken({
    accessToken: 'token-b',
    refreshToken: 'rb',
    expiresAt,
  });
  return { clientA, clientB };
}

describe('EnhancedOAuthClient 缓存键隔离（issue #612）', () => {
  it('多实例各自 getToken 返回自己的 token', async () => {
    const { clientA, clientB } = await seedClients();
    expect(await clientA.getToken()).toBe('token-a');
    expect(await clientB.getToken()).toBe('token-b');
  });

  it('clearCache 只清理本实例，不影响其他实例缓存', async () => {
    const { clientA, clientB } = await seedClients();
    await clientA.clearCache();
    expect(await clientB.getToken()).toBe('token-b');
  });
});
