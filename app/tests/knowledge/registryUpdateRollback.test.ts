/**
 * Issue #1301：KnowledgeBaseRegistry.updateBase persist 失败回滚内存元数据。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseRegistry } from '@openliri/knowledge/KnowledgeBaseRegistry';

let root: string;
let registry: KnowledgeBaseRegistry;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'kb-registry-update-rollback-'));
  registry = new KnowledgeBaseRegistry();
  registry.setKnowledgeRoot(root);
  await registry.createBase('notes', 'Notes');
  await registry.listBases();
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseRegistry 更新失败回滚', () => {
  it('persist 失败不污染内存元数据；恢复后正常更新', async () => {
    const regPath = registry.getRegistryPath();
    rmSync(regPath, { force: true });
    mkdirSync(regPath);

    await expect(
      registry.updateBase('notes', { label: 'New' })
    ).rejects.toThrow();
    expect((await registry.getBase('notes'))?.label).toBe('Notes');
    const listed = await registry.listBases();
    expect(listed.find((b) => b.name === 'notes')?.label).toBe('Notes');

    rmSync(regPath, { recursive: true, force: true });
    const updated = await registry.updateBase('notes', { label: 'New' });
    expect(updated.label).toBe('New');
    expect((await registry.getBase('notes'))?.label).toBe('New');
  });
});
