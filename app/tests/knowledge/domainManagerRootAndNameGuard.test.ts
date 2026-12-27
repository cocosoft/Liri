/**
 * Issue #1405：DomainManager 使用注入 domainsRoot 且校验域名。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { DomainManager } from '@openliri/knowledge/domain/DomainManager';

let home: string;
let customRoot: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-domain-home-'));
  customRoot = mkdtempSync(join(tmpdir(), 'kb-domain-root-'));
  setUserDataDirOverride(home);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, customRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('DomainManager 根路径与域名校验', () => {
  it('使用注入根创建/读取域；非法域名拒绝；默认域不回归', async () => {
    const dm = new DomainManager(customRoot);
    const cfg = await dm.create('botany');
    expect(cfg.name).toBe('botany');
    expect(existsSync(join(customRoot, 'botany', '.domain.yaml'))).toBe(true);
    expect((await dm.getConfig('botany'))?.name).toBe('botany');
    expect((await dm.list()).some((d) => d.name === 'botany')).toBe(true);

    await expect(dm.create('../escape')).rejects.toThrow(/非法域名/);
    await expect(dm.create('a/b')).rejects.toThrow(/非法域名/);
    expect(await dm.getConfig('../escape')).toBeNull();
    expect(existsSync(join(customRoot, '..', 'escape'))).toBe(false);

    expect((await dm.getConfig('default'))?.name).toBe('default');
  });
});
