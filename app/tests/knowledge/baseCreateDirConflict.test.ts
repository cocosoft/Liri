/**
 * Issue #296：createBase 目标目录已存在（孤儿目录）时不得登记。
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
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-create-conflict-'));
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

describe('createBase 目标目录冲突', () => {
  it('孤儿目录存在时抛错且不登记、不改文件', async () => {
    await registry.createBase('src', '源');
    mkdirSync(join(root, 'orphan'), { recursive: true });
    writeFileSync(join(root, 'orphan', 'keep.md'), 'KEEP', 'utf-8');

    await expect(registry.createBase('orphan', '孤儿')).rejects.toThrow();
    const data = JSON.parse(
      readFileSync(join(root, '.pyapp-knowledge.json'), 'utf-8')
    ) as { bases: Record<string, unknown> };
    expect(data.bases['orphan']).toBeUndefined();
    expect(readFileSync(join(root, 'orphan', 'keep.md'), 'utf-8')).toBe('KEEP');
  });
});
