/**
 * OAuthStorage 可靠性回归（issue #127）
 *
 * 锁三件事：
 * ① 保存/读取 roundtrip 正常，无 .tmp 残留，非 Windows 权限 0600；
 * ② 目录不存在时 listKeys 返回 []；
 * ③ 目录路径异常（如指向普通文件）时 listKeys 抛出错误而不是静默返回 []。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOAuthStorage } from '@openliri/infra/oauth';

const tmpDirs: string[] = [];
let prevKey: string | undefined;

beforeEach(() => {
  prevKey = process.env.OAUTH_ENCRYPTION_KEY;
  process.env.OAUTH_ENCRYPTION_KEY =
    'test-key-1234567890abcdef1234567890abcdef';
});

afterEach(() => {
  if (prevKey === undefined) delete process.env.OAUTH_ENCRYPTION_KEY;
  else process.env.OAUTH_ENCRYPTION_KEY = prevKey;
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'liri-oauth-storage-'));
  tmpDirs.push(dir);
  return dir;
}

describe('OAuthStorage 原子保存与错误传播（issue #127）', () => {
  it('save/load roundtrip、无临时残留、0600 权限', async () => {
    const dir = makeTmpDir();
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    const token = {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: Date.now() + 1000,
      scopes: ['read'],
    };

    await storage.saveToken('github', token);
    expect(await storage.loadToken('github')).toEqual(token);
    expect(await storage.listKeys()).toEqual(['github']);
    expect(
      readdirSync(storageDir).filter((name) => name.endsWith('.tmp'))
    ).toEqual([]);
    const tokenFiles = readdirSync(storageDir).filter((name) =>
      name.endsWith('.token.enc')
    );
    expect(tokenFiles).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect(statSync(join(storageDir, tokenFiles[0]!)).mode & 0o777).toBe(
        0o600
      );
    }
  });

  it('不同 serverKey 不碰撞：a.b 与 a_b 各自保存/加载/删除', async () => {
    const dir = makeTmpDir();
    const storage = createOAuthStorage(join(dir, 'tokens'));
    const tokenA = {
      accessToken: 'a',
      refreshToken: 'ra',
      expiresAt: 1,
      scopes: ['a'],
    };
    const tokenB = {
      accessToken: 'b',
      refreshToken: 'rb',
      expiresAt: 2,
      scopes: ['b'],
    };

    await storage.saveToken('a.b', tokenA);
    await storage.saveToken('a_b', tokenB);

    expect((await storage.listKeys()).sort()).toEqual(['a.b', 'a_b']);
    expect(await storage.loadToken('a.b')).toEqual(tokenA);
    expect(await storage.loadToken('a_b')).toEqual(tokenB);

    await storage.deleteToken('a.b');
    expect(await storage.loadToken('a.b')).toBeNull();
    expect(await storage.loadToken('a_b')).toEqual(tokenB);
    expect(await storage.listKeys()).toEqual(['a_b']);
  });

  it('兼容旧命名文件：load/delete 回退 legacy 路径', async () => {
    const dir = makeTmpDir();
    const storageDir = join(dir, 'tokens');
    const storage = createOAuthStorage(storageDir);
    const token = {
      accessToken: 'legacy-a',
      refreshToken: 'legacy-r',
      expiresAt: 3,
      scopes: [],
    };
    await storage.saveToken('github', token);
    const newFiles = readdirSync(storageDir).filter((name) =>
      name.endsWith('.token.enc')
    );
    expect(newFiles).toHaveLength(1);
    const legacyPath = join(storageDir, 'github.token.enc');
    copyFileSync(join(storageDir, newFiles[0]!), legacyPath);
    unlinkSync(join(storageDir, newFiles[0]!));

    expect(await storage.loadToken('github')).toEqual(token);
    expect(await storage.listKeys()).toEqual(['github']);

    await storage.deleteToken('github');
    expect(await storage.loadToken('github')).toBeNull();
  });

  it('目录不存在时 listKeys 返回 []', async () => {
    const dir = makeTmpDir();
    const storage = createOAuthStorage(join(dir, 'missing'));
    expect(await storage.listKeys()).toEqual([]);
  });

  it('存储路径为普通文件时 listKeys 抛错（不吞错为空数组）', async () => {
    const dir = makeTmpDir();
    const asFile = join(dir, 'not-a-dir');
    writeFileSync(asFile, 'x');
    const storage = createOAuthStorage(asFile);
    await expect(storage.listKeys()).rejects.toThrow();
  });
});
