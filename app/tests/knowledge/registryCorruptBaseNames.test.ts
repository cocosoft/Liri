/**
 * Issue #1511：KnowledgeBaseRegistry.load 过滤非法 base 名称。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

const meta = {
  label: 'X',
  enabled: true,
  icon: '📁',
  createdAt: 1,
  source: 'user',
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-corrupt-names-'));
  writeFileSync(
    join(root, '.pyapp-knowledge.json'),
    JSON.stringify({
      version: 1,
      bases: {
        '../escape': { ...meta, label: 'Escape' },
        CON: { ...meta, label: 'CON' },
        'a/b': { ...meta, label: 'Slash' },
        notes: { ...meta, label: 'Notes' },
      },
    }),
    'utf-8'
  );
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

describe('KnowledgeBaseRegistry 损坏注册表名称过滤', () => {
  it('非法 base key 被忽略；合法条目不回归', async () => {
    const bases = await registry.listBases();
    expect(bases.map((b) => b.name)).toEqual(['notes']);
    expect((await registry.getBase('notes'))?.label).toBe('Notes');
    expect(await registry.getBase('../escape')).toBeNull();
  });
});
