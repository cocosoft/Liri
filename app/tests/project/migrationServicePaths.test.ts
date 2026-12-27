import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  getUserDataDirOverride,
  resolveDataDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { migrateLegacyFiles } from '@modules/project/MigrationService';

const homes: string[] = [];
const previousOverride = getUserDataDirOverride();

function makeHome(): string {
  const home = join(
    tmpdir(),
    `migration-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
  );
  mkdirSync(join(home, 'projects'), { recursive: true });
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

describe('MigrationService.migrateLegacyFiles — 路径解析与失败重试', () => {
  it('使用当前数据目录 override 的动态路径迁移旧项目', () => {
    const home = makeHome();
    const oldProjectDir = join(home, 'projects', 'old-proj');
    mkdirSync(oldProjectDir, { recursive: true });
    writeFileSync(
      join(oldProjectDir, 'rules.md'),
      '### [goal] legacy\n',
      'utf8'
    );

    setUserDataDirOverride(home);
    try {
      const result = migrateLegacyFiles();
      const newProjectsDir = join(resolveDataDir(), 'projects');
      expect(result.copied).toBe(1);
      expect(existsSync(join(newProjectsDir, 'old-proj', 'rules.md'))).toBe(
        true
      );
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(true);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });

  it('单项目迁移失败不写完成标记、回滚本次创建文件并可重试成功', () => {
    const home = makeHome();
    const goodDir = join(home, 'projects', 'good-proj');
    const badDir = join(home, 'projects', 'bad-proj');
    mkdirSync(goodDir, { recursive: true });
    mkdirSync(join(badDir, 'nested'), { recursive: true });
    writeFileSync(join(goodDir, 'rules.md'), '### [goal] good\n', 'utf8');
    writeFileSync(join(badDir, 'rules.md'), '### [goal] bad\n', 'utf8');

    setUserDataDirOverride(home);
    try {
      const newProjectsDir = join(resolveDataDir(), 'projects');
      const badTarget = join(newProjectsDir, 'bad-proj');
      mkdirSync(badTarget, { recursive: true });
      // 目标同名路径为文件，旧目录同名路径为目录 → 迁移冲突失败
      writeFileSync(join(badTarget, 'nested'), 'blocker', 'utf8');

      const first = migrateLegacyFiles();
      expect(first.copied).toBe(1);
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(false);
      // 本次创建的 rules.md 已回滚；原有冲突文件保留
      expect(existsSync(join(badTarget, 'rules.md'))).toBe(false);
      expect(readFileSync(join(badTarget, 'nested'), 'utf8')).toBe('blocker');

      // 修复故障后重试：失败项目应被迁移并写入完成标记
      rmSync(join(badTarget, 'nested'), { force: true });
      const second = migrateLegacyFiles();
      expect(second.copied).toBe(1);
      expect(existsSync(join(badTarget, 'rules.md'))).toBe(true);
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(true);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
