/**
 * GitHub #187：per-turn 写入放大优化
 * - memory-index.json 不再持久化可重算的 token 数组，加载时按需重建；
 * - 关系图内容未变化时不重复写盘。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { MemoryRetrieverImpl } from '@openliri/infra/memory/retrievers/MemoryRetriever';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import { decodePayload } from '@openliri/infra/utils/MemoryFileEnvelope';

const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'memory-write-amplification-'));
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

describe('记忆写入放大优化（#187）', () => {
  it('memory-index.json 不落盘 token 数组，加载后仍可检索', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    const created = await manager.createMemory({
      content: '写入放大优化 部署门禁 alpha 检索',
      metadata: createMemoryMetadata({ name: '部署门禁', type: 'decision' }),
    });
    await manager.getRetriever().saveIndex();

    const indexPath = join(dir, 'memory-index.json');
    const decoded = decodePayload(readFileSync(indexPath, 'utf-8'));
    expect(decoded.status).not.toBe('corrupt');
    if (decoded.status === 'corrupt') return;
    const parsed = JSON.parse(decoded.payload) as {
      memories: Array<Record<string, unknown>>;
    };
    expect(parsed.memories.length).toBeGreaterThan(0);
    expect(parsed.memories[0].nameTokens).toBeUndefined();
    expect(parsed.memories[0].contentTokens).toBeUndefined();
    expect(parsed.memories[0].tagTokens).toBeUndefined();

    const retriever = new MemoryRetrieverImpl(dir);
    await retriever.loadIndex();
    const hits = await retriever.retrieve('部署门禁', 5);
    expect(hits.map((m) => m.id)).toContain(created.id);
  });

  it('关系图未变化时第二次保存不重写文件（mtime 不变）', async () => {
    const dir = makeDir();
    const manager = new MemoryManagerImpl(dir);
    await manager.saveRelationGraph();
    const graphPath = join(dir, 'memory-relation-graph.json');
    expect(existsSync(graphPath)).toBe(true);
    const firstMtime = statSync(graphPath).mtimeMs;

    await new Promise((resolve) => setTimeout(resolve, 30));
    await manager.saveRelationGraph();
    expect(statSync(graphPath).mtimeMs).toBe(firstMtime);
  });
});
