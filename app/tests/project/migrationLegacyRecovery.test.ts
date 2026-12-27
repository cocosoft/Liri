import { describe, it, expect, afterAll } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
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
    `migration-recover-home-${Date.now()}-${Math.random().toString(16).slice(2)}`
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

describe('MigrationService.migrateLegacyFiles — 中断恢复', () => {
  it('目标目录已存在但缺文件时补齐缺失文件且不覆盖已有文件', () => {
    const home = makeHome();
    const oldDir = join(home, 'projects', 'p-recover');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, 'rules.md'), 'old rules', 'utf8');
    writeFileSync(join(oldDir, 'artifacts.json'), 'old artifacts', 'utf8');

    setUserDataDirOverride(home);
    try {
      const newProjectsDir = join(resolveDataDir(), 'projects');
      const newDir = join(newProjectsDir, 'p-recover');
      mkdirSync(newDir, { recursive: true });
      writeFileSync(join(newDir, 'rules.md'), 'new rules', 'utf8');

      const result = migrateLegacyFiles();

      expect(result.copied).toBe(1);
      expect(readFileSync(join(newDir, 'artifacts.json'), 'utf8')).toBe(
        'old artifacts'
      );
      expect(readFileSync(join(newDir, 'rules.md'), 'utf8')).toBe('new rules');
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(true);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });

  it('递归复制旧项目子目录与嵌套文件', () => {
    const home = makeHome();
    const oldDir = join(home, 'projects', 'p-nested');
    mkdirSync(join(oldDir, 'files', 'deep'), { recursive: true });
    writeFileSync(join(oldDir, 'rules.md'), 'old rules', 'utf8');
    writeFileSync(join(oldDir, 'files', 'nested.txt'), 'nested', 'utf8');
    writeFileSync(join(oldDir, 'files', 'deep', 'a.txt'), 'deep', 'utf8');

    setUserDataDirOverride(home);
    try {
      const newProjectsDir = join(resolveDataDir(), 'projects');
      const newDir = join(newProjectsDir, 'p-nested');
      const result = migrateLegacyFiles();
      expect(result.copied).toBe(1);
      expect(readFileSync(join(newDir, 'files', 'nested.txt'), 'utf8')).toBe(
        'nested'
      );
      expect(readFileSync(join(newDir, 'files', 'deep', 'a.txt'), 'utf8')).toBe(
        'deep'
      );
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(true);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });

  it('目标路径被文件占用时失败不写 marker，保留原文件并可重试', () => {
    const home = makeHome();
    const oldDir = join(home, 'projects', 'p-blocked');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, 'rules.md'), 'old rules', 'utf8');
    writeFileSync(join(oldDir, 'artifacts.json'), 'old artifacts', 'utf8');

    setUserDataDirOverride(home);
    try {
      const newProjectsDir = join(resolveDataDir(), 'projects');
      mkdirSync(newProjectsDir, { recursive: true });
      const newDir = join(newProjectsDir, 'p-blocked');
      writeFileSync(newDir, 'blocker', 'utf8');

      const first = migrateLegacyFiles();
      expect(first.copied).toBe(0);
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(false);
      expect(readFileSync(newDir, 'utf8')).toBe('blocker');

      rmSync(newDir, { force: true });
      const second = migrateLegacyFiles();
      expect(second.copied).toBe(1);
      expect(readFileSync(join(newDir, 'artifacts.json'), 'utf8')).toBe(
        'old artifacts'
      );
      expect(existsSync(join(newProjectsDir, '.migrated_v8'))).toBe(true);
    } finally {
      setUserDataDirOverride(previousOverride);
    }
  });
});
