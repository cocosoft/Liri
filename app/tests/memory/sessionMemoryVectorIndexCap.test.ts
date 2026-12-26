import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import { SessionMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class FakeEmbedding implements EmbeddingRefPort {
  async embedOne(): Promise<number[]> {
    return [0.1, 0.2];
  }
  async embed(texts: string[]): Promise<{ embeddings: number[][] }> {
    return { embeddings: texts.map(() => [0.1, 0.2]) };
  }
}

describe('Phase 35：会话记忆向量索引会话上限', () => {
  it('超过上限时逐出最早索引的会话，保持有界', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mem-vector-cap-'));
    dirs.push(dir);
    const manager = new SessionMemoryManager(dir, {}, new FakeEmbedding());
    for (let i = 0; i < 70; i += 1) {
      await manager.indexMemoryItems(`s${i}`, [
        { type: 'decision', content: `item-${i}` },
      ]);
    }
    const stats = manager.getVectorIndexStats();
    expect(stats.sessions).toBeLessThanOrEqual(64);
    expect(stats.sessions).toBeGreaterThan(0);
  });
});
