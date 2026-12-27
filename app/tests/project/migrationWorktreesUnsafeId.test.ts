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
    `worktree-migrate-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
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

describe('MigrationService.migrateWorktrees — 不安全 id 校验与幂等', () => {
  it('不安全 id 重复迁移幂等，不重复创建项目', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    try {
      const first = migrateWorktrees(
        [{ id: 'bad/id', name: 'Unsafe' }],
        'default'
      );
      expect(first).toEqual({ created: 1, skipped: 0 });

      const second = migrateWorktrees(
        [{ id: 'bad/id', name: 'Unsafe' }],
        'default'
      );
      expect(second).toEqual({ created: 0, skipped: 1 });
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });

  it('穿越形态 id 不误命中已有项目', () => {
    const home = makeHome();
    setUserDataDirOverride(home);
    try {
      const existing = migrateWorktrees(
        [{ id: 'proj_existing', name: 'Existing' }],
        'default'
      );
      expect(existing).toEqual({ created: 1, skipped: 0 });

      const other = migrateWorktrees(
        [{ id: 'x/../proj_existing', name: 'Other' }],
        'default'
      );
      expect(other).toEqual({ created: 1, skipped: 0 });
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
