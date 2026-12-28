import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addLogHandler } from '@openliri/infra/monitoring/logs/Logger';
import type { StructuredLogEntry } from '@openliri/infra/monitoring/logs/types';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';
import { SessionMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

class CircuitOpenEmbedding implements EmbeddingRefPort {
  calls = 0;
  async embedOne(): Promise<number[]> {
    this.calls += 1;
    const err = new Error('embedding circuit open');
    (err as Error & { code?: string }).code = 'EMBEDDING_CIRCUIT_OPEN';
    throw err;
  }
  async embed(): Promise<{ embeddings: number[][] }> {
    this.calls += 1;
    const err = new Error('embedding circuit open');
    (err as Error & { code?: string }).code = 'EMBEDDING_CIRCUIT_OPEN';
    throw err;
  }
}

describe('Phase 35：记忆向量化遇熔断只告警一次', () => {
  it('连续两次索引失败只产生一条 warn，不刷屏', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mem-circuit-'));
    dirs.push(dir);
    const embedding = new CircuitOpenEmbedding();
    const manager = new SessionMemoryManager(dir, {}, embedding);
    const entries: StructuredLogEntry[] = [];
    const stop = addLogHandler((entry) => entries.push(entry));
    try {
      await manager.indexMemoryItems('s1', [
        { type: 'decision', content: 'a' },
      ]);
      await manager.indexMemoryItems('s1', [
        { type: 'decision', content: 'b' },
      ]);
    } finally {
      stop();
    }
    const warns = entries.filter(
      (e) =>
        e.module === 'session:memory' &&
        e.message === '记忆向量化失败，不影响主流程' &&
        e.level === 'warn'
    );
    expect(warns).toHaveLength(1);
    expect(embedding.calls).toBe(2);
  });
});
