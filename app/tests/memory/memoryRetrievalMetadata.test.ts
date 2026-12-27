/**
 * GitHub #161：检索索引必须完整保留 MemoryMetadata，且 validate/access 更新需同步索引。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MemoryManagerImpl,
  setMemoryEvidenceProvider,
} from '@openliri/infra/memory/MemoryManager';
import { MemoryRetrieverImpl } from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-retrieval-meta-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  setMemoryEvidenceProvider(null);
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('检索结果 metadata 保真（#161）', () => {
  it('retrieve/hybridSearch 返回完整 metadata（含 sessionId/importance/pinned/verifiedAt/ruleNote）', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const verifiedAt = new Date('2026-01-02T03:04:05.000Z');
    const testedAt = new Date('2026-01-03T03:04:05.000Z');
    const created = await manager.createMemory({
      content: '部署前必须运行全部门禁检查',
      metadata: createMemoryMetadata({
        name: '部署门禁',
        description: '发布前检查',
        type: 'decision',
        sessionId: 'session-meta-1',
        importance: 0.9,
        isPinned: true,
        accessLevel: 'private',
        encrypted: true,
        verifiedAt,
        accessCount: 3,
        ruleNote: { rule: '发布前跑门禁', testedAt, evidenceSeqs: [1, 2] },
      }),
    });

    const direct = await manager.getRetriever().retrieve('部署门禁', 5);
    expect(direct.map((m) => m.id)).toContain(created.id);
    const hit = direct.find((m) => m.id === created.id)!;
    expect(hit.metadata.sessionId).toBe('session-meta-1');
    expect(hit.metadata.importance).toBe(0.9);
    expect(hit.metadata.isPinned).toBe(true);
    expect(hit.metadata.accessLevel).toBe('private');
    expect(hit.metadata.encrypted).toBe(true);
    expect(hit.metadata.verifiedAt).toBeInstanceOf(Date);
    expect(hit.metadata.verifiedAt?.toISOString()).toBe(
      verifiedAt.toISOString()
    );
    expect(hit.metadata.accessCount).toBe(3);
    expect(hit.metadata.ruleNote?.rule).toBe('发布前跑门禁');
    expect(hit.metadata.ruleNote?.testedAt).toBeInstanceOf(Date);

    const relevant = await manager.getRelevantMemories('部署门禁', 5);
    const relHit = relevant.find((m) => m.id === created.id)!;
    expect(relHit.metadata.sessionId).toBe('session-meta-1');
    expect(relHit.metadata.isPinned).toBe(true);
  });

  it('索引持久化后重启加载仍保留完整 metadata 与 Date 字段', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const verifiedAt = new Date('2026-02-02T03:04:05.000Z');
    const created = await manager.createMemory({
      content: '部署前必须运行全部门禁检查',
      metadata: createMemoryMetadata({
        name: '部署门禁',
        type: 'decision',
        sessionId: 'session-meta-2',
        importance: 0.8,
        verifiedAt,
      }),
    });
    await manager.getRetriever().saveIndex();

    const retriever = new MemoryRetrieverImpl(dir);
    await retriever.loadIndex();
    const hits = await retriever.retrieve('部署门禁', 5);
    const hit = hits.find((m) => m.id === created.id)!;
    expect(hit.metadata.sessionId).toBe('session-meta-2');
    expect(hit.metadata.importance).toBe(0.8);
    expect(hit.metadata.verifiedAt).toBeInstanceOf(Date);
    expect(hit.metadata.verifiedAt?.toISOString()).toBe(
      verifiedAt.toISOString()
    );
  });

  it('validate 确认后 flush 并持久化 memory-index.json（新实例可读到 verifiedAt）', async () => {
    const dir = makeDir();
    setMemoryEvidenceProvider(async (_sessionId, query) => [
      { role: 'user', content: `证据 ${query} 后缀` },
    ]);
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: '逐字原文内容 AAAABBBB',
      metadata: createMemoryMetadata({
        name: '待验证',
        type: 'decision',
        sessionId: 'session-validate-1',
      }),
    });

    await manager.runMaintenancePass();

    const retriever = new MemoryRetrieverImpl(dir);
    await retriever.loadIndex();
    const hits = await retriever.retrieve('逐字原文', 5);
    const hit = hits.find((m) => m.id === created.id)!;
    expect(hit.metadata.verifiedAt).toBeInstanceOf(Date);
  });

  it('recordMemoryAccess 同步更新索引中的 accessCount', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: '部署前必须运行全部门禁检查',
      metadata: createMemoryMetadata({ name: '部署门禁', type: 'decision' }),
    });

    await manager.recordMemoryAccess([created.id]);
    const hits = await manager.getRetriever().retrieve('部署门禁', 5);
    expect(hits.find((m) => m.id === created.id)?.metadata.accessCount).toBe(1);
  });
});
