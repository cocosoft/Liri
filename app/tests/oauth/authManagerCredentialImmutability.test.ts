/**
 * DefaultAuthManager 凭据引用隔离回归（issue #1633）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultAuthManager } from '@openliri/infra/system/auth/AuthManager';
import { TokenManager } from '@openliri/infra/oauth/services/TokenManager';
import {
  createOAuthStorage,
  type OAuthStorage,
} from '@openliri/infra/oauth/services/OAuthStorage';

type TokenManagerInternals = { storage: OAuthStorage };

let root: string;
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  root = mkdtempSync(join(tmpdir(), 'liri-auth-manager-immutable-'));
});

afterEach(() => {
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // 忽略清理失败
  }
});

describe('DefaultAuthManager 凭据引用隔离（issue #1633）', () => {
  it('set/get/getAuthConfig 均隔离 OAuth 令牌与云凭据引用', async () => {
    const storage = createOAuthStorage(join(root, 'tokens'));
    const manager = TokenManager.getInstance();
    const internals = manager as unknown as TokenManagerInternals;
    const originalStorage = internals.storage;
    internals.storage = storage;
    const auth = new DefaultAuthManager();
    try {
      manager.clearAllTokens();
      const expiresAt = Date.now() + 60 * 60 * 1000;
      const input = {
        accessToken: 'at',
        refreshToken: 'rt',
        expiresAt,
        tokenType: 'Bearer',
        scopes: ['read'],
      };
      auth.setOAuthTokens(input);
      input.accessToken = 'tampered';
      input.scopes.push('admin');

      const tokens = await auth.getOAuthTokens();
      expect(tokens?.accessToken).toBe('at');
      expect(tokens?.scopes).toEqual(['read']);

      tokens!.accessToken = 'evil';
      tokens!.scopes!.push('admin');
      const again = await auth.getOAuthTokens();
      expect(again?.accessToken).toBe('at');
      expect(again?.scopes).toEqual(['read']);
      expect(manager.getCachedToken('default')?.accessToken).toBe('at');
      expect(manager.getCachedToken('default')?.scopes).toEqual(['read']);

      const config = auth.getAuthConfig();
      config.oauth!.accessToken = 'evil';
      config.oauth!.scopes?.push('admin');
      const afterConfig = await auth.getOAuthTokens();
      expect(afterConfig?.accessToken).toBe('at');
      expect(afterConfig?.scopes).toEqual(['read']);

      const credInput = { accessKey: 'ak', secretKey: 'sk' };
      auth.setCloudCredentials('aws', credInput);
      credInput.secretKey = 'tampered';
      const cred = await auth.getCloudCredentials('aws');
      expect(cred?.secretKey).toBe('sk');
      cred!.secretKey = 'evil';
      expect((await auth.getCloudCredentials('aws'))?.secretKey).toBe('sk');

      const config2 = auth.getAuthConfig();
      const awsEntry = config2.cloudCredentials?.get('aws');
      if (!awsEntry) throw new Error('aws credentials missing');
      awsEntry.secretKey = 'map-tampered';
      expect((await auth.getCloudCredentials('aws'))?.secretKey).toBe('sk');
    } finally {
      auth.clearAuth();
      await new Promise((resolve) => setTimeout(resolve, 20));
      internals.storage = originalStorage;
      manager.clearAllTokens();
    }
  });
});
