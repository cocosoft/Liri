/**
 * Issue #1521：migrateDirectory 跳过隐藏目录（快照/回收站）。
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
  dir = mkdtempSync(join(tmpdir(), 'kb-schema-migration-hidden-'));
  writeFileSync(join(dir, 'good.md'), '# Good\nbody', 'utf-8');
  mkdirSync(join(dir, '.knowledge-snapshots', 'Doc'), {
    recursive: true,
  });
  writeFileSync(
    join(dir, '.knowledge-snapshots', 'Doc', 'snapshot_old.md'),
    'ORIGINAL SNAPSHOT',
    'utf-8'
  );
  mkdirSync(join(dir, '.knowledge-trash', 'docs'), {
    recursive: true,
  });
  writeFileSync(
    join(dir, '.knowledge-trash', 'docs', 'old.md'),
    'ORIGINAL TRASH',
    'utf-8'
  );
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('Schema 迁移隐藏目录过滤', () => {
  it('隐藏快照/回收站不被改写；正常文件迁移不回归', async () => {
    const r = await migrateDirectory(dir);
    expect(r.migrated).toBe(1);
    expect(r.errors).toEqual([]);

    const good = readFileSync(join(dir, 'good.md'), 'utf-8');
    expect(good.startsWith('---')).toBe(true);
    expect(good).toContain('schema_version: 1');

    expect(
      readFileSync(
        join(dir, '.knowledge-snapshots', 'Doc', 'snapshot_old.md'),
        'utf-8'
      )
    ).toBe('ORIGINAL SNAPSHOT');
    expect(
      readFileSync(join(dir, '.knowledge-trash', 'docs', 'old.md'), 'utf-8')
    ).toBe('ORIGINAL TRASH');
  });
});
