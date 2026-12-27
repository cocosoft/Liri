/**
 * GitHub #231：生产/默认/历史记忆类型必须可被扫描与索引重建保留。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isValidMemoryType } from '@openliri/infra/memory';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { MemoryScannerImpl } from '@openliri/infra/memory/scanners/MemoryScanner';
import { MemoryRetrieverImpl } from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-legacy-types-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('生产/默认记忆类型注册（#231）', () => {
  it('conversation 与 memdir/默认兼容类型均为合法类型', () => {
    for (const type of [
      'conversation',
      'user',
      'feedback',
      'project',
      'reference',
    ]) {
      expect(isValidMemoryType(type)).toBe(true);
    }
    // createMemoryMetadata 缺省 type 也必须合法
    expect(isValidMemoryType(createMemoryMetadata({ name: 'x' }).type)).toBe(
      true
    );
  });

  it('conversation 记忆落盘后可被扫描并在重建索引后检索到', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'alpha 会话对话聚合内容',
      metadata: createMemoryMetadata({
        name: 'alpha-conversation',
        type: 'conversation',
        tags: ['auto-extracted'],
      }),
    });
    await manager.getAllMemories();

    const scanned = await new MemoryScannerImpl().scan(dir);
    expect(scanned.map((m) => m.id)).toContain(created.id);

    const retriever = new MemoryRetrieverImpl(dir);
    await retriever.buildMemoryIndex();
    const hits = await retriever.searchMemories('alpha-conversation');
    expect(hits.map((m) => m.id)).toContain(created.id);
  });
});
