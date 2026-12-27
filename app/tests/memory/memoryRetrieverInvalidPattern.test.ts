/**
 * GitHub #464：MemoryRetriever.searchMemories 非法正则 pattern 回退字面匹配不崩溃。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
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

describe('searchMemories 非法正则回退（#464）', () => {
  it('pattern "[" 不抛错且按字面命中；合法正则仍生效', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-retriever-regex-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'alpha [bracket] test',
      metadata: createMemoryMetadata({ name: 'bracket', type: 'decision' }),
    });
    const retriever = manager.getRetriever();

    const literalHits = await retriever.searchMemories('[');
    expect(literalHits.map((m) => m.id)).toContain(created.id);

    const regexHits = await retriever.searchMemories('alpha.*test');
    expect(regexHits.map((m) => m.id)).toContain(created.id);
  });
});
