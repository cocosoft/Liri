/**
 * OAuthStorage 损坏令牌文件容错回归（issue #491）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

describe('OAuthStorage 损坏令牌文件容错（issue #491）', () => {
  it('单个损坏 v2 文件被跳过，其他有效 token 仍可列出和加载', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-corrupt-'));
    tmpDirs.push(dir);
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    const token = {
      accessToken: 'good-token',
      refreshToken: 'good-refresh',
      expiresAt: Date.now() + 60_000,
      scopes: ['read'],
    };
    await storage.saveToken('good', token);
    writeFileSync(
      join(storageDir, 'v2_00000000000000000000000000000000.token.enc'),
      'not-a-valid-ciphertext'
    );

    expect(await storage.listKeys()).toEqual(['good']);
    expect(await storage.loadToken('good')).toEqual(token);
  });

  it('存储目录为普通文件时仍抛错（#127 契约保持）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-corrupt-'));
    tmpDirs.push(dir);
    const asFile = join(dir, 'not-a-dir');
    writeFileSync(asFile, 'x');
    const storage = createOAuthStorage(asFile);
    await expect(storage.listKeys()).rejects.toThrow();
  });
});
