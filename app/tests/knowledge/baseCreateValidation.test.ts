/**
 * Issue #514：KnowledgeBaseRegistry.createBase 校验 label/icon。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-base-create-validation-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry.createBase 字段校验', () => {
  it('非法 label/icon 回退安全默认，合法值 trim 后生效', async () => {
    await registry.listBases();

    const fallback = await registry.createBase('notes', '   ', 123 as never);
    expect(fallback.label).toBe('notes');
    expect(fallback.icon).toBe('📁');

    const valid = await registry.createBase('docs', ' 文档 ', ' 📒 ');
    expect(valid.label).toBe('文档');
    expect(valid.icon).toBe('📒');

    const persisted = JSON.parse(
      readFileSync(join(root, '.pyapp-knowledge.json'), 'utf-8')
    ) as {
      bases: Record<string, { label: string; icon: string }>;
    };
    expect(persisted.bases.notes?.label).toBe('notes');
    expect(persisted.bases.notes?.icon).toBe('📁');
    expect(persisted.bases.docs?.label).toBe('文档');
    expect(persisted.bases.docs?.icon).toBe('📒');

    const names = (await registry.listBases()).map((b) => b.name);
    expect(names).toContain('notes');
    expect(names).toContain('docs');
  });
});
