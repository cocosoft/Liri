/**
 * OAuthStorage.saveToken 字段形状校验回归（issue #2441）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthStorage } from '@openliri/infra/oauth';

const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];
const dirs: string[] = [];

afterEach(() => {
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

function makeStorage() {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
  const dir = mkdtempSync(join(tmpdir(), 'oauth-save-validation-'));
  dirs.push(dir);
  return createOAuthStorage(join(dir, 'tokens'));
}

describe('OAuthStorage.saveToken 校验（issue #2441）', () => {
  it('畸形 accessToken/expiresAt/scopes 被拒绝且不落盘', async () => {
    const storage = makeStorage();
    const badTokens = [
      { accessToken: '', expiresAt: Date.now() },
      { accessToken: '   ', expiresAt: Date.now() },
      { accessToken: 'at', expiresAt: Number.NaN },
      { accessToken: 'at', expiresAt: Infinity },
      { accessToken: 'at', expiresAt: Date.now(), scopes: 'read' },
      { accessToken: 'at', expiresAt: Date.now(), scopes: [1] },
      { accessToken: 'at', expiresAt: Date.now(), refreshToken: 42 },
      { accessToken: 'at', expiresAt: Date.now(), tokenType: 42 },
    ];
    for (const token of badTokens) {
      await expect(
        storage.saveToken('bad-server', token as never)
      ).rejects.toThrow();
      expect(await storage.loadToken('bad-server')).toBeNull();
    }
  });

  it('合法 token（含可选字段、缺省 refreshToken）正常读写', async () => {
    const storage = makeStorage();
    const expiresAt = Date.now() + 60_000;
    await storage.saveToken('ok-server', {
      accessToken: 'at-ok',
      expiresAt,
      scopes: ['read', 'write'],
      tokenType: 'Bearer',
    } as never);
    expect(await storage.loadToken('ok-server')).toEqual({
      accessToken: 'at-ok',
      refreshToken: '',
      expiresAt,
      scopes: ['read', 'write'],
      tokenType: 'Bearer',
    });
  });
});
