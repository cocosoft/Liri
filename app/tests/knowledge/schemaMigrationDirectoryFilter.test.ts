/**
 * Issue #1463：migrateDirectory 仅迁移普通 .md 文件，跳过 .md 命名目录。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateDirectory } from '@openliri/knowledge/KnowledgeSchemaMigration';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-schema-migration-'));
  writeFileSync(join(dir, 'good.md'), '# Good\nbody', 'utf-8');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'sub', 'a.md'), '# A\nbody', 'utf-8');
  mkdirSync(join(dir, 'notes.md'), { recursive: true });
  writeFileSync(join(dir, 'notes.md', 'inner.txt'), 'inner', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('Schema 迁移目录过滤', () => {
  it('.md 命名目录不触发错误；正常文件/嵌套文件迁移成功', async () => {
    const r = await migrateDirectory(dir);
    expect(r.errors).toEqual([]);
    expect(r.migrated).toBe(2);
    const good = readFileSync(join(dir, 'good.md'), 'utf-8');
    expect(good.startsWith('---')).toBe(true);
    expect(good).toContain('schema_version: 1');
  });
});
