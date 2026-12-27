/**
 * Issue #255：cloneBase 目标目录已存在（未登记）时不得覆盖文件。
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
  root = mkdtempSync(join(tmpdir(), 'kb-clone-conflict-'));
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

describe('cloneBase 目标目录冲突', () => {
  it('孤儿目标目录存在时抛错且不覆盖文件；正常目标可克隆', async () => {
    await registry.createBase('src', '源');
    writeFileSync(join(root, 'src', 'dup.md'), 'SOURCE', 'utf-8');
    mkdirSync(join(root, 'orphan'), { recursive: true });
    writeFileSync(join(root, 'orphan', 'dup.md'), 'ORPHAN', 'utf-8');

    await expect(registry.cloneBase('src', 'orphan')).rejects.toThrow();
    expect(readFileSync(join(root, 'orphan', 'dup.md'), 'utf-8')).toBe(
      'ORPHAN'
    );

    const cloned = await registry.cloneBase('src', 'clone2');
    expect(cloned.name).toBe('clone2');
    expect(readFileSync(join(root, 'clone2', 'dup.md'), 'utf-8')).toBe(
      'SOURCE'
    );
  });
});
