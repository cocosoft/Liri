/**
 * 启动知识迁移不覆盖用户文件回归（P0-07）
 *
 * 约束：旧路径只有在新路径文件不存在时才复制；用户已修改的同名文件必须保留；
 * 迁移完成后写入完成标记，后续启动不重复迁移。
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { migrateKnowledgeBase } from '@openliri/knowledge/KnowledgeMigration';

let tempRoot: string;
let tempHome: string;
let oldDir: string;
let newDir: string;
let previousOverride: string | null;
let previousProjectDir: string | undefined;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  previousProjectDir = process.env.LIRI_PROJECT_DIR;
  tempRoot = mkdtempSync(join(tmpdir(), 'kb-migrate-project-'));
  tempHome = mkdtempSync(join(tmpdir(), 'kb-migrate-home-'));
  oldDir = join(tempRoot, 'app', 'docs', '知识库');
  newDir = join(tempHome, 'knowledge');
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });
  process.env.LIRI_PROJECT_DIR = tempRoot;
  setUserDataDirOverride(tempHome);
});

afterEach(() => {
  if (previousProjectDir === undefined) {
    delete process.env.LIRI_PROJECT_DIR;
  } else {
    process.env.LIRI_PROJECT_DIR = previousProjectDir;
  }
  setUserDataDirOverride(previousOverride);
  rmSync(tempRoot, { recursive: true, force: true });
  rmSync(tempHome, { recursive: true, force: true });
});

describe('migrateKnowledgeBase 数据保全', () => {
  it('用户已修改的同名知识文件不被旧路径覆盖', async () => {
    writeFileSync(join(oldDir, '示例文档.md'), '# 旧版本内容', 'utf-8');
    writeFileSync(join(newDir, '示例文档.md'), '# 用户修改版本', 'utf-8');

    const result = await migrateKnowledgeBase();

    expect(result.migrated).toBe(0);
    expect(readFileSync(join(newDir, '示例文档.md'), 'utf-8')).toBe(
      '# 用户修改版本'
    );
    expect(existsSync(join(newDir, '.legacy-knowledge-migration.json'))).toBe(
      true
    );
  });

  it('新路径不存在同名文件时正常复制并写完成标记', async () => {
    writeFileSync(join(oldDir, '新文档.md'), '# 旧文档', 'utf-8');

    const result = await migrateKnowledgeBase();

    expect(result.migrated).toBe(1);
    expect(readFileSync(join(newDir, '新文档.md'), 'utf-8')).toBe('# 旧文档');
    expect(existsSync(join(newDir, '.legacy-knowledge-migration.json'))).toBe(
      true
    );
  });
});
