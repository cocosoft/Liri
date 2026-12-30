/**
 * 空 frontmatter 迁移不产生双 frontmatter 回归（issue #2537）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateKnowledgeSchema } from '@openliri/knowledge/KnowledgeSchemaMigration';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-schema-empty-fm-'));
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放滞后交给系统清理
  }
});

describe('KnowledgeSchemaMigration 空 frontmatter（issue #2537）', () => {
  it('识别空 frontmatter 并只生成单个 frontmatter', async () => {
    const file = join(dir, 'empty.md');
    writeFileSync(file, '---\n---\nbody', 'utf-8');

    const result = await migrateKnowledgeSchema(file);

    expect(result.migrated).toBe(true);
    const content = readFileSync(file, 'utf-8');
    expect(content.match(/^---$/gm)).toHaveLength(2);
    expect(content).toContain('schema_version: 1');
    expect(content).not.toContain('---\n---');
    expect(content.trim().endsWith('body')).toBe(true);
  });
});
