/**
 * Issue #1431：KnowledgeBaseRegistry.getBase 名称规范化。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-getbase-trim-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  await registry.createBase(' notes ', 'Notes');
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry.getBase 名称规范化', () => {
  it('trim 后命中；非法/不存在返回 null', async () => {
    expect((await registry.getBase(' notes '))?.name).toBe('notes');
    expect((await registry.getBase('notes'))?.name).toBe('notes');
    expect(await registry.getBase('../escape')).toBeNull();
    expect(await registry.getBase('missing')).toBeNull();
  });
});
