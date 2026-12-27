/**
 * /login --oauth 链路回归（issue #167）
 *
 * 锁三件事：
 * ① resolveOAuthLoginConfig 按 provider 解析 env 配置 / 未配置返回 null；
 * ② exchangeOAuthLoginCode 单次表单交换授权码并校验 state；
 * ③ 未知/未配置 provider 的 executeLogin 返回明确错误（不再抛 startOAuthFlow TypeError）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CommandContext, CommandResult } from '@modules/commands';
import { createOAuthProviderStore } from '@openliri/infra/oauth/OAuthProviderStore';
import {
  exchangeOAuthLoginCode,
  resolveOAuthLoginConfig,
} from '../../src/commands/login/oauthFlow.js';
import { executeLogin } from '../../src/commands/login/login.js';

const envKeys = [
  'OAUTH_GITHUB_CLIENT_ID',
  'OAUTH_GITHUB_CLIENT_SECRET',
  'OAUTH_GITHUB_REDIRECT_URI',
  'OAUTH_GOOGLE_CLIENT_ID',
  'OAUTH_GOOGLE_CLIENT_SECRET',
  'OAUTH_GOOGLE_REDIRECT_URI',
  'Liri_API_KEY',
];
const envSnapshot = new Map<string, string | undefined>();
let tempDir = '';
let testStore: ReturnType<typeof createOAuthProviderStore>;

beforeEach(() => {
  for (const key of envKeys) {
    envSnapshot.set(key, process.env[key]);
    delete process.env[key];
  }
  tempDir = mkdtempSync(join(tmpdir(), 'liri-login-oauth-'));
  testStore = createOAuthProviderStore(join(tempDir, 'providers.json'));
});

afterEach(() => {
  for (const key of envKeys) {
    const value = envSnapshot.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('OAuth 登录配置解析（issue #167）', () => {
  it('按 provider 读取 env 配置，未知/缺 clientId 返回 null', () => {
    expect(resolveOAuthLoginConfig('github', testStore)).toBeNull();

    process.env['OAUTH_GITHUB_CLIENT_ID'] = 'gh-cid';
    process.env['OAUTH_GITHUB_CLIENT_SECRET'] = 'gh-secret';
    process.env['OAUTH_GITHUB_REDIRECT_URI'] = 'http://localhost/cb';
    const github = resolveOAuthLoginConfig('github', testStore);
    expect(github?.clientId).toBe('gh-cid');
    expect(github?.clientSecret).toBe('gh-secret');
    expect(github?.redirectUri).toBe('http://localhost/cb');
    expect(github?.authorizeUrl).toContain('github.com');

    expect(resolveOAuthLoginConfig('unknown', testStore)).toBeNull();
  });
});

describe('授权码交换 helper（issue #167）', () => {
  it('单次表单交换并返回 token；state 不匹配报错', async () => {
    const captured: Array<{ body: string; contentType: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        captured.push({
          body: Buffer.concat(chunks).toString('utf8'),
          contentType: String(req.headers['content-type'] ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: 'at-123',
            token_type: 'Bearer',
            expires_in: 3600,
            refresh_token: 'rt-123',
            scope: 'read:user user:email',
          })
        );
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const oauthConfig = {
        authorizeUrl: `${baseUrl}/authorize`,
        tokenUrl: `${baseUrl}/token`,
        profileUrl: `${baseUrl}/user`,
        clientId: 'cid',
        clientSecret: 'secret',
        redirectUri: 'http://localhost/cb',
        scopes: ['read:user'],
      };

      const result = await exchangeOAuthLoginCode({
        oauthConfig,
        callbackUrl: 'http://localhost/cb?code=auth-code&state=state-ok',
        expectedState: 'state-ok',
        codeVerifier: 'verifier-1',
      });

      expect(result.accessToken).toBe('at-123');
      expect(captured).toHaveLength(1);
      expect(captured[0]!.contentType).toContain(
        'application/x-www-form-urlencoded'
      );
      const params = new URLSearchParams(captured[0]!.body);
      expect(params.get('grant_type')).toBe('authorization_code');
      expect(params.get('code')).toBe('auth-code');
      expect(params.get('code_verifier')).toBe('verifier-1');
      expect(params.get('redirect_uri')).toBe('http://localhost/cb');
      expect(params.get('client_id')).toBe('cid');
      expect(params.get('client_secret')).toBe('secret');

      await expect(
        exchangeOAuthLoginCode({
          oauthConfig,
          callbackUrl: 'http://localhost/cb?code=auth-code&state=wrong',
          expectedState: 'state-ok',
          codeVerifier: 'verifier-1',
        })
      ).rejects.toThrow();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('/login --oauth 错误路径（issue #167）', () => {
  it('未知/未配置 provider 返回错误结果，不再抛 startOAuthFlow TypeError', async () => {
    const result: CommandResult = await executeLogin(
      '--oauth --provider unknown',
      {} as CommandContext
    );
    expect(result.success).toBe(false);
    expect(result.type).toBe('error');
    expect(String(result.message)).toContain('unknown');
    expect(String(result.message)).not.toContain('startOAuthFlow');
  });
});
