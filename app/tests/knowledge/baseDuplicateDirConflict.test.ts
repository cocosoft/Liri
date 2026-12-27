/**
 * Issue #269：duplicateConfig 目标目录已存在时不得登记/修改孤儿目录。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-dup-conflict-'));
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

function readRegistry(): { bases: Record<string, unknown> } {
  return JSON.parse(
    readFileSync(join(root, '.pyapp-knowledge.json'), 'utf-8')
  ) as { bases: Record<string, unknown> };
}

describe('duplicateConfig 目标目录冲突', () => {
  it('孤儿目标目录存在时抛错且不登记；正常目标创建空副本', async () => {
    await registry.createBase('src', '源');
    mkdirSync(join(root, 'orphan'), { recursive: true });
    writeFileSync(join(root, 'orphan', 'keep.md'), 'KEEP', 'utf-8');

    await expect(registry.duplicateConfig('src', 'orphan')).rejects.toThrow();
    expect(readRegistry().bases['orphan']).toBeUndefined();
    expect(readFileSync(join(root, 'orphan', 'keep.md'), 'utf-8')).toBe('KEEP');

    await registry.duplicateConfig('src', 'copy');
    expect(readRegistry().bases['copy']).toBeDefined();
    expect(existsSync(join(root, 'copy'))).toBe(true);
    expect(readdirSync(join(root, 'copy'))).toEqual([]);
  });
});
