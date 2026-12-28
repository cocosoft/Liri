/**
 * OAuthStorage.listKeys 去重回归（issue #1217）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthStorage } from '@openliri/infra/oauth/services/OAuthStorage';

const tmpDirs: string[] = [];
const originalKey = process.env['OAUTH_ENCRYPTION_KEY'];

beforeEach(() => {
  process.env['OAUTH_ENCRYPTION_KEY'] =
    'test-key-1234567890abcdef1234567890abcdef';
});

afterEach(() => {
  if (originalKey === undefined) delete process.env['OAUTH_ENCRYPTION_KEY'];
  else process.env['OAUTH_ENCRYPTION_KEY'] = originalKey;
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

describe('OAuthStorage.listKeys 去重（issue #1217）', () => {
  it('v2 与 legacy 共存同一 key 时仅返回一次', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-dedupe-'));
    tmpDirs.push(dir);
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    await storage.saveToken('github', {
      accessToken: 'at',
      refreshToken: 'rt',
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ['read'],
    });
    const v2File = readdirSync(storageDir).find((name) =>
      name.endsWith('.token.enc')
    );
    if (!v2File) throw new Error('v2 token file missing');
    copyFileSync(
      join(storageDir, v2File),
      join(storageDir, 'github.token.enc')
    );

    expect(await storage.listKeys()).toEqual(['github']);
    await storage.deleteAllTokens();
    expect(
      readdirSync(storageDir).filter((name) => name.endsWith('.token.enc'))
    ).toEqual([]);
  });
});
