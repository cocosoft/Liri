/**
 * Issue #2803：会话记忆 embedding 熔断回退关键词检索时，诊断必须可被调用方读取。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionMemoryManager } from '@openliri/service/session/memory/SessionMemoryManager';
import type { EmbeddingRefPort } from '@openliri/service/runtime/api/embeddingPorts';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      // @ignore-catch
    }
  }
});

describe('SessionMemoryManager 降级诊断（#2803）', () => {
  it('embedding 熔断导致关键词回退时标记 degraded/keyword-only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-memory-degraded-'));
    dirs.push(dir);
    const circuitError = Object.assign(new Error('embedding unavailable'), {
      code: 'EMBEDDING_CIRCUIT_OPEN',
    });
    const embedding = {
      embedOne: async () => {
        throw circuitError;
      },
      embed: async () => {
        throw circuitError;
      },
    } as unknown as EmbeddingRefPort;
    const service = new SessionMemoryManager(dir, {}, embedding);
    const memory = service.initMemory('s1');
    service.appendToMemory(memory, [
      { type: 'decision', content: '部署前先跑门禁' },
    ]);

    const hits = await service.searchMemory('s1', '部署', 5);
    expect(hits.some((item) => item.content.includes('部署'))).toBe(true);
    const diag = service.getLastSearchDiagnostics?.();
    expect(diag?.degraded).toBe(true);
    expect(diag?.mode).toBe('keyword-only');
    expect(diag?.reasons).toContain('semantic-search-unavailable');
  });
});
