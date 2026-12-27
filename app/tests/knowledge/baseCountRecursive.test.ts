/**
 * Issue #244：KnowledgeBaseRegistry.countDocs 递归统计嵌套文档。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-base-count-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  mkdirSync(join(root, 'default', 'sub'), { recursive: true });
  mkdirSync(join(root, 'default', '.hidden'), { recursive: true });
  mkdirSync(join(root, 'default', 'raw'), { recursive: true });
  writeFileSync(join(root, 'default', 'a.md'), '# A', 'utf-8');
  writeFileSync(join(root, 'default', 'sub', 'nested.md'), '# Nested', 'utf-8');
  writeFileSync(join(root, 'default', '.hidden', 'x.md'), '# X', 'utf-8');
  writeFileSync(join(root, 'default', 'raw', 'y.md'), '# Y', 'utf-8');
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry.countDocs', () => {
  it('递归统计嵌套 .md，跳过 hidden 与 raw', async () => {
    expect(await registry.countDocs('default')).toBe(2);
  });
});
