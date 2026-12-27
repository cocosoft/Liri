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
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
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
    if (process.platform !== 'win32') {
      expect(statSync(join(storageDir, 'github.token.enc')).mode & 0o777).toBe(
        0o600
      );
    }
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
