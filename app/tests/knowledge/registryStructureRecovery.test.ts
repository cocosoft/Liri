/**
 * Issue #377：注册表 JSON 结构损坏时应重建默认注册表。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-corrupt-'));
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function writeRegistry(value: unknown): void {
  writeFileSync(
    join(root, '.pyapp-knowledge.json'),
    JSON.stringify(value),
    'utf-8'
  );
}

function readRegistry(): { bases: Record<string, unknown> } {
  return JSON.parse(
    readFileSync(join(root, '.pyapp-knowledge.json'), 'utf-8')
  ) as { bases: Record<string, unknown> };
}

describe('KnowledgeBaseRegistry 结构损坏恢复', () => {
  it('缺少 bases 时重建默认注册表并持久化', async () => {
    writeRegistry({ version: 1 });
    const registry = new KnowledgeBaseRegistry();
    registry.setKnowledgeRoot(root);

    const bases = await registry.listBases();
    expect(bases.map((b) => b.name)).toContain('default');
    expect(readRegistry().bases.default).toBeDefined();
  });

  it('bases 为 null 时同样重建默认注册表', async () => {
    writeRegistry({ version: 1, bases: null });
    const registry = new KnowledgeBaseRegistry();
    registry.setKnowledgeRoot(root);

    const bases = await registry.listBases();
    expect(bases.map((b) => b.name)).toContain('default');
    expect(readRegistry().bases.default).toBeDefined();
  });
});
