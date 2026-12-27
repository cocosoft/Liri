import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { migrateWorktrees } from '@modules/project/MigrationService';

const homes: string[] = [];
const previousOverride = getUserDataDirOverride();

function makeHome(): string {
  const home = join(
    tmpdir(),
    `worktree-invalid-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  mkdirSync(home, { recursive: true });
  homes.push(home);
  return home;
}

afterAll(() => {
  setUserDataDirOverride(previousOverride);
  for (const home of homes) {
    try {
      rmSync(home, { force: true, recursive: true });
    } catch {
      /* 清理失败不阻断 */
    }
  }
});

describe('MigrationService.migrateWorktrees — 入参运行时校验', () => {
  it('非数组入参不抛错并返回零计数', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    try {
      expect(migrateWorktrees(null as never, 'default')).toEqual({
        created: 0,
        skipped: 0,
      });
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });

  it('跳过 null/缺 name 项并继续迁移合法 worktree', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    try {
      const result = migrateWorktrees(
        [null as never, {} as never, { id: 'ok-1', name: 'OK' }],
        'default'
      );
      expect(result).toEqual({ created: 1, skipped: 0 });
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
