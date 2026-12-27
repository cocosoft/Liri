/**
 * OAuthStorage token 载荷结构校验回归（issue #581）
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

type StorageInternals = {
  getEncryptionKey: () => Promise<Buffer>;
  encrypt: (data: string, key: Buffer) => Buffer;
};

async function writeEncryptedPayload(
  storage: ReturnType<typeof createOAuthStorage>,
  storageDir: string,
  serverKey: string,
  payload: unknown
): Promise<void> {
  const internals = storage as unknown as StorageInternals;
  const key = await internals.getEncryptionKey();
  const encrypted = internals.encrypt(JSON.stringify(payload), key);
  const digest = createHash('sha256')
    .update(serverKey, 'utf8')
    .digest('hex')
    .slice(0, 32);
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(
    join(storageDir, `v2_${digest}.token.enc`),
    encrypted
  );
}

describe('OAuthStorage token 载荷结构校验（issue #581）', () => {
  it('缺少有效 accessToken 的载荷被拒绝且 listKeys 跳过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-shape-'));
    tmpDirs.push(dir);
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    await writeEncryptedPayload(storage, storageDir, 'bad-missing', {
      serverKey: 'bad-missing',
      expiresAt: Date.now() + 60_000,
      refreshToken: 'r',
    });
    await expect(storage.loadToken('bad-missing')).rejects.toThrow(
      'accessToken'
    );
    expect(await storage.listKeys()).toEqual([]);
  });

  it('非对象载荷被拒绝且 listKeys 跳过', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-shape-'));
    tmpDirs.push(dir);
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    await writeEncryptedPayload(storage, storageDir, 'bad-null', null);
    await expect(storage.loadToken('bad-null')).rejects.toThrow('JSON 对象');
    expect(await storage.listKeys()).toEqual([]);
  });

  it('合法载荷缺少 refreshToken 时归一为空串并保留可选字段', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-shape-'));
    tmpDirs.push(dir);
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    const expiresAt = Date.now() + 60_000;
    await writeEncryptedPayload(storage, storageDir, 'no-refresh', {
      serverKey: 'no-refresh',
      accessToken: 'at-x',
      expiresAt,
      scopes: ['read'],
    });
    expect(await storage.loadToken('no-refresh')).toEqual({
      accessToken: 'at-x',
      refreshToken: '',
      expiresAt,
      scopes: ['read'],
    });
    expect(await storage.listKeys()).toEqual(['no-refresh']);
  });
});
