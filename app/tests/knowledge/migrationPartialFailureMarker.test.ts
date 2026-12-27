/**
 * Issue #1399：迁移存在错误时不写完成标记，可重试。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { migrateKnowledgeBase } from '@openliri/knowledge/KnowledgeMigration';

let home: string;
let project: string;
let previousOverride: string | null;
let previousProject: string | undefined;
let previousPyappProject: string | undefined;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  previousProject = process.env['LIRI_PROJECT_DIR'];
  previousPyappProject = process.env['PYAPP_PROJECT_DIR'];
  home = mkdtempSync(join(tmpdir(), 'kb-migration-marker-home-'));
  project = mkdtempSync(join(tmpdir(), 'kb-migration-marker-project-'));
  setUserDataDirOverride(home);
  process.env['LIRI_PROJECT_DIR'] = project;
  process.env['PYAPP_PROJECT_DIR'] = project;
  const oldDir = join(project, 'app', 'docs', '知识库');
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(oldDir, 'ok.md'), '# ok', 'utf-8');
  writeFileSync(join(oldDir, 'conflict.md'), '# conflict', 'utf-8');
  const newDir = join(home, 'knowledge');
  mkdirSync(join(newDir, 'conflict.md'), { recursive: true });
});

afterEach(() => {
  if (previousProject === undefined) delete process.env['LIRI_PROJECT_DIR'];
  else process.env['LIRI_PROJECT_DIR'] = previousProject;
  if (previousPyappProject === undefined) {
    delete process.env['PYAPP_PROJECT_DIR'];
  } else {
    process.env['PYAPP_PROJECT_DIR'] = previousPyappProject;
  }
  setUserDataDirOverride(previousOverride);
  for (const dir of [home, project]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('知识库迁移失败标记', () => {
  it('部分失败不写完成标记；修复后可重试并最终写标记', async () => {
    const newDir = join(home, 'knowledge');
    const marker = join(newDir, '.legacy-knowledge-migration.json');
    const r = await migrateKnowledgeBase();
    expect(r.migrated).toBe(1);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(existsSync(join(newDir, 'ok.md'))).toBe(true);
    expect(existsSync(marker)).toBe(false);

    rmSync(join(newDir, 'conflict.md'), {
      recursive: true,
      force: true,
    });
    const r2 = await migrateKnowledgeBase();
    expect(r2.errors).toEqual([]);
    expect(r2.migrated).toBe(1);
    expect(existsSync(join(newDir, 'conflict.md'))).toBe(true);
    expect(existsSync(marker)).toBe(true);
  });
});
