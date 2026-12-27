/**
 * Issue #1615：KnowledgeBaseRegistry.countDocs 入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-count-guard-'));
  mkdirSync(join(root, 'notes'), { recursive: true });
  writeFileSync(join(root, 'notes', 'a.md'), '# A', 'utf-8');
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

describe('KnowledgeBaseRegistry countDocs 守卫', () => {
  it('非字符串 baseName 返回 0；正常计数/越界不回归', async () => {
    expect(await registry.countDocs({} as never)).toBe(0);
    expect(await registry.countDocs('notes')).toBe(1);
    expect(await registry.countDocs('../escape')).toBe(0);
  });
});
