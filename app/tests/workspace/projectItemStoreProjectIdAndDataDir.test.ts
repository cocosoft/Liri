/**
 * P0（issue #2585）+ P1（issue #2586）：`ProjectItemStore` 的 projectId 路径段防线
 * 与「建目录必须用实例自己的 dataDir」回归。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolveDataDir } from '@openliri/infra/environment';
import { ProjectItemStore } from '@modules/workspace/ProjectItemStore';

const created: string[] = [];

function makeDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'project-item-guard-'));
  created.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('ProjectItemStore — projectId 路径段防线（#2585）', () => {
  it('拒绝 ../ / 分隔符 / 盘符 projectId', () => {
    const dataDir = makeDataDir();
    expect(() => new ProjectItemStore('../../evil', dataDir)).toThrow(
      /projectId 非法/
    );
    expect(() => new ProjectItemStore('a/b', dataDir)).toThrow(
      /projectId 非法/
    );
    expect(() => new ProjectItemStore('a\\b', dataDir)).toThrow(
      /projectId 非法/
    );
    expect(() => new ProjectItemStore('C:evil', dataDir)).toThrow(
      /projectId 非法/
    );
  });

  it('正常 projectId 仍可建库', async () => {
    const dataDir = makeDataDir();
    const pid = `p-${Date.now()}`;
    const store = new ProjectItemStore(pid, dataDir);
    await store.initialize();
    try {
      expect(store.path).toBe(join(dataDir, 'projects', pid, 'items.db'));
      expect(existsSync(store.path)).toBe(true);
    } finally {
      await store.close();
    }
  });
});

describe('ProjectItemStore — 建目录与 dbPath 同根（#2586）', () => {
  it('显式 dataDir 时不在全局数据目录产生幽灵目录', async () => {
    const explicit = makeDataDir();
    const pid = `p-datadir-${Date.now()}`;
    const globalDir = join(resolveDataDir(), 'projects', pid);
    expect(existsSync(globalDir)).toBe(false);

    const store = new ProjectItemStore(pid, explicit);
    await store.initialize();
    try {
      expect(existsSync(join(explicit, 'projects', pid))).toBe(true);
      expect(existsSync(globalDir)).toBe(false);
    } finally {
      await store.close();
    }
  });
});
