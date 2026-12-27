/**
 * GitHub #740：归档失败的超限记忆不得从顶层索引排除。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ConfigManager,
  getConfigManager,
  setConfigManagerForTest,
} from '@openliri/infra/config';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('保留上限归档失败与顶层索引一致性（#740）', () => {
  it('archiveMemory 全部失败时 1001 条仍全部保留在 MEMORY.md', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-retention-fail-'));
    dirs.push(root);
    const configPath = join(root, 'config.json');
    writeFileSync(configPath, '{}', 'utf-8');
    const originalManager = getConfigManager();
    const testManager = new ConfigManager(configPath);
    testManager.enableConfigs();
    setConfigManagerForTest(testManager);
    testManager.setValue('memory.retention.enforce', true);

    try {
      const memoryDir = join(root, 'memory');
      const store = new MemoryStoreImpl(memoryDir);
      const now = new Date();
      for (let i = 0; i < 1001; i++) {
        await store.saveMemory({
          id: `ret_${i}`,
          content: `retention content ${i}`,
          metadata: createMemoryMetadata({
            name: `m${i}`,
            type: 'reference',
            importance: 0.5,
          }),
          createdAt: now,
          updatedAt: now,
        });
      }
      await store.flushBatch();
      await store.close();

      const manager = new MemoryManagerImpl(memoryDir);
      await manager.getAllMemories();
      const internal = manager as unknown as {
        store: { archiveMemory(id: string): Promise<boolean> };
      };
      const archiveFailures: string[] = [];
      internal.store.archiveMemory = async (id: string) => {
        archiveFailures.push(id);
        return false;
      };

      const cleaned = await manager.cleanupExpiredMemories();
      expect(cleaned).toBe(0);
      expect(archiveFailures).toHaveLength(1);
      const index = readFileSync(
        join(memoryDir, 'global', 'MEMORY.md'),
        'utf-8'
      );
      expect(index).toContain('共 1001 条');
    } finally {
      setConfigManagerForTest(originalManager);
    }
  }, 120_000);
});
