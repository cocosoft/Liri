/**
 * GitHub #729：MemoryRetriever 加载索引时非法日期回退/忽略。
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
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import {
  decodePayload,
  encodePayload,
} from '@openliri/infra/utils/MemoryFileEnvelope';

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

describe('索引加载非法日期回退（#729）', () => {
  it('非法 createdAt/updatedAt 回退有效 Date，非法可选日期为 undefined', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-index-invalid-date-'));
    dirs.push(dir);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: 'index date content',
      metadata: createMemoryMetadata({ name: 'idx', type: 'decision' }),
    });
    const retriever = manager.getRetriever();
    await retriever.saveIndex();

    const indexPath = join(dir, 'memory-index.json');
    const decoded = decodePayload(readFileSync(indexPath, 'utf-8'));
    expect(decoded.status).not.toBe('corrupt');
    if (decoded.status === 'corrupt') return;
    const data = JSON.parse(decoded.payload) as {
      memories: Array<Record<string, unknown>>;
    };
    const item = data.memories[0];
    item.createdAt = 'not-a-date';
    item.updatedAt = 'also-bad';
    item.expiresAt = 'nope';
    item.verifiedAt = 'nope';
    item.ruleNote = { rule: 'test', testedAt: 'nope' };
    writeFileSync(indexPath, encodePayload(JSON.stringify(data)), 'utf-8');

    const reloadedManager = new MemoryManagerImpl(dir);
    const reloadedRetriever = reloadedManager.getRetriever();
    reloadedRetriever.clearMemoryIndex();
    await reloadedRetriever.loadIndex();

    const loaded = reloadedRetriever.getMemoryIndex().get(created.id);
    expect(loaded).toBeDefined();
    expect(Number.isNaN(loaded!.createdAt.getTime())).toBe(false);
    expect(Number.isNaN(loaded!.updatedAt.getTime())).toBe(false);
    expect(loaded!.expiresAt).toBeUndefined();
    expect(loaded!.verifiedAt).toBeUndefined();
    expect(loaded!.ruleNote?.testedAt).toBeUndefined();
  });
});
