/**
 * Issue #1674：非法 frontmatter YAML 不被二次包裹。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateKnowledgeSchema } from '@openliri/knowledge/KnowledgeSchemaMigration';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-schema-migration-malformed-'));
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('Schema 迁移非法 frontmatter', () => {
  it('非法 YAML 返回错误且不写文件；正常迁移不回归', async () => {
    const malformed = join(dir, 'm.md');
    const original = '---\ntitle: [unclosed\n---\nbody';
    writeFileSync(malformed, original, 'utf-8');
    const r = await migrateKnowledgeSchema(malformed);
    expect(r.migrated).toBe(false);
    expect(r.error).toBeTruthy();
    expect(readFileSync(malformed, 'utf-8')).toBe(original);

    const nofm = join(dir, 'nofm.md');
    writeFileSync(nofm, '# Hello\nbody', 'utf-8');
    const r2 = await migrateKnowledgeSchema(nofm);
    expect(r2.migrated).toBe(true);
    expect(readFileSync(nofm, 'utf-8').startsWith('---')).toBe(true);

    const up = join(dir, 'up.md');
    writeFileSync(up, '---\ntitle: U\nschema_version: 1\n---\nbody', 'utf-8');
    const r3 = await migrateKnowledgeSchema(up);
    expect(r3.migrated).toBe(false);
  });
});
