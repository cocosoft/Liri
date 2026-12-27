/**
 * FilePermissionStorage 一致性与原子写回归（issue #190）
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'fs';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { OperationType, PermissionAction } from '@openliri/infra/permission';
import { FilePermissionStorage } from '@openliri/infra/permission/FilePermissionStorage';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // 忽略清理失败
    }
  }
});

function makeStorage(): { dir: string; storage: FilePermissionStorage } {
  const dir = mkdtempSync(join(tmpdir(), 'liri-perm-storage-'));
  tmpDirs.push(dir);
  return { dir, storage: new FilePermissionStorage(dir) };
}

function makeRule(id: string) {
  return {
    id,
    resourceId: 'bash',
    operation: OperationType.EXECUTE,
    action: PermissionAction.ALLOW,
    priority: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('FilePermissionStorage 一致性（issue #190）', () => {
  it('同一 mtime 但内容/size 变化时缓存失效并重读', async () => {
    const { dir, storage } = makeStorage();
    const rulesPath = join(dir, 'rules.json');
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
    utimesSync(rulesPath, fixedTime, fixedTime);
    const beforeStat = statSync(rulesPath);

    expect(await storage.getRulesByResource('bash')).toEqual([]);

    writeFileSync(rulesPath, JSON.stringify([makeRule('r1')], null, 2));
    utimesSync(rulesPath, fixedTime, fixedTime);
    const afterStat = statSync(rulesPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(afterStat.size).not.toBe(beforeStat.size);

    const rules = await storage.getRulesByResource('bash');
    expect(rules).toHaveLength(1);
    expect(rules[0]!.id).toBe('r1');
  });

  it('写盘失败不污染读缓存，重试不重复写入（issue #900）', async () => {
    const { storage } = makeStorage();
    await storage.saveRule(makeRule('r1'));
    await storage.getAllRules();

    const renameSpy = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename-fail');
    });
    try {
      await expect(storage.saveRule(makeRule('r2'))).rejects.toThrow();
      expect((await storage.getAllRules()).map((rule) => rule.id)).toEqual([
        'r1',
      ]);
    } finally {
      renameSpy.mockRestore();
    }

    await storage.saveRule(makeRule('r2'));
    expect((await storage.getAllRules()).map((rule) => rule.id)).toEqual([
      'r1',
      'r2',
    ]);

    const list = await storage.getAllRules();
    list.push(makeRule('r3'));
    expect((await storage.getAllRules()).map((rule) => rule.id)).toEqual([
      'r1',
      'r2',
    ]);
  });

  it('写入失败保留原文件且无临时残留', async () => {
    const { dir, storage } = makeStorage();
    const rulesPath = join(dir, 'rules.json');
    await storage.saveRule(makeRule('r1'));
    const original = readFileSync(rulesPath, 'utf8');

    const renameSpy = spyOn(fs, 'renameSync').mockImplementation(() => {
      throw new Error('rename-fail');
    });
    try {
      await expect(storage.saveRule(makeRule('r2'))).rejects.toThrow();
      expect(readFileSync(rulesPath, 'utf8')).toBe(original);
      expect(
        readdirSync(dir).filter((name) => name.endsWith('.tmp'))
      ).toEqual([]);
    } finally {
      renameSpy.mockRestore();
    }

    expect(readFileSync(rulesPath, 'utf8')).toBe(original);
    await storage.saveRule(makeRule('r2'));
    expect(readFileSync(rulesPath, 'utf8')).toContain('r2');
  });
});
