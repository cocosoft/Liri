/**
 * OAUTH_ENCRYPTION_KEY 缺失时 loadToken/listKeys 不逐 token 刷 error 回归（issue #2610）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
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

describe('OAuthStorage 密钥缺失日志去重（issue #2610）', () => {
  it('loadToken/listKeys 返回空且只 warn 一次、不逐 token 记 error', async () => {
    delete process.env['OAUTH_ENCRYPTION_KEY'];
    const dir = mkdtempSync(join(tmpdir(), 'oauth-missing-key-'));
    dirs.push(dir);
    const storageDir = join(dir, 'tokens');
    mkdirSync(storageDir, { recursive: true });
    const digest = createHash('sha256')
      .update('server-a', 'utf8')
      .digest('hex')
      .slice(0, 32);
    writeFileSync(join(storageDir, `v2_${digest}.token.enc`), Buffer.from('x'));

    const logger = getLogger('OAuthStorage');
    const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});
    const errorSpy = spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const storage = createOAuthStorage(storageDir);
      expect(await storage.loadToken('server-a')).toBeNull();
      expect(await storage.loadToken('server-a')).toBeNull();
      expect(await storage.listKeys()).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
      expect(warnSpy.mock.calls.length).toBeLessThanOrEqual(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
