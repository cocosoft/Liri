/**
 * OAuthStorage.deleteAllTokens 清理全部 token 文件回归（issue #532）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthStorage } from '@openliri/infra/oauth';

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

describe('OAuthStorage.deleteAllTokens（issue #532）', () => {
  it('清理有效、损坏与 legacy 全部 .token.enc 文件', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-delete-all-'));
    tmpDirs.push(dir);
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    await storage.saveToken('good', {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: Date.now() + 60_000,
      scopes: [],
    });
    writeFileSync(
      join(storageDir, 'v2_00000000000000000000000000000000.token.enc'),
      'not-a-valid-ciphertext'
    );
    writeFileSync(join(storageDir, 'github.token.enc'), 'legacy-content');

    await storage.deleteAllTokens();
    expect(
      readdirSync(storageDir).filter((name) => name.endsWith('.token.enc'))
    ).toEqual([]);
    expect(await storage.listKeys()).toEqual([]);
  });

  it('目录不存在时 no-op；存储路径为普通文件时抛错', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-delete-all-'));
    tmpDirs.push(dir);
    const missing = createOAuthStorage(join(dir, 'missing'));
    await expect(missing.deleteAllTokens()).resolves.toBeUndefined();

    const asFile = join(dir, 'not-a-dir');
    writeFileSync(asFile, 'x');
    const bad = createOAuthStorage(asFile);
    await expect(bad.deleteAllTokens()).rejects.toThrow();
  });
});
