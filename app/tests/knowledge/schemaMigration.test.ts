/**
 * 知识 schema 迁移 frontmatter 保真回归（P2-05）
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateKnowledgeSchema } from '@openliri/knowledge/KnowledgeSchemaMigration';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-schema-migration-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows：句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeSchemaMigration frontmatter 保真', () => {
  it('版本迁移保留 YAML 数组形态而不是压成逗号字符串', async () => {
    const file = join(root, 'doc.md');
    writeFileSync(
      file,
      '---\ntitle: 文档\ntags:\n  - a\n  - b\nschema_version: 0\n---\n\n正文',
      'utf-8'
    );

    const result = await migrateKnowledgeSchema(file);

    expect(result.migrated).toBe(true);
    const content = readFileSync(file, 'utf-8');
    expect(content).toContain('schema_version: 1');
    expect(content).toContain('- a');
    expect(content).toContain('- b');
    expect(content).not.toContain('tags: a, b');
  });

  it('无 frontmatter 时标题取文件名（Windows 路径不整段写入）', async () => {
    const sub = join(root, 'nested');
    mkdirSync(sub, { recursive: true });
    const file = join(sub, '文档名.md');
    writeFileSync(file, '正文内容', 'utf-8');

    await migrateKnowledgeSchema(file);

    const content = readFileSync(file, 'utf-8');
    expect(content).toContain('title: 文档名');
    expect(content).not.toContain('nested');
  });
});
