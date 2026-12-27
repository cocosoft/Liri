/**
 * Issue #1271：KnowledgeBaseRegistry.updateBase 非对象 updates 不抛 TypeError。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-update-guard-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  await registry.createBase('notes', 'Notes');
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry.updateBase 入参守卫', () => {
  it('非对象 updates 无操作；正常更新与不存在语义不变', async () => {
    const unchanged = await registry.updateBase('notes', null as never);
    expect(unchanged.name).toBe('notes');
    expect(unchanged.label).toBe('Notes');
    const unchanged2 = await registry.updateBase('notes', undefined as never);
    expect(unchanged2.label).toBe('Notes');

    const updated = await registry.updateBase('notes', {
      label: 'New Label',
    });
    expect(updated.label).toBe('New Label');
    expect((await registry.getBase('notes'))?.label).toBe('New Label');

    await expect(registry.updateBase('missing', null as never)).rejects.toThrow(
      /不存在/
    );
  });
});
