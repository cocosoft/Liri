/**
 * GitHub #106：memory_search 必须回传稳定 id，调用方才能把 id 交给 memory_read。
 *
 * 旧实现：全局记忆命中映射漏了 `id`，MCP 结果里 `id: ''` 或只有名称，
 * 无法按 id 回读创建时的记忆。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { searchMemory } from '@modules/tools/memorySearchService';
import { MemoryManagerImpl } from '@openliri/infra/memory/MemoryManager';
import { createMemoryMetadata } from '@openliri/infra/memory/types/MemoryMetadata';
import { formatMemorySearchResults } from '../../src/entrypoints/mcp-memory';

const createdDirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-memory-id-'));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('memory_search 结果 id', () => {
  it('searchMemory(global) 命中携带 id', async () => {
    const { hits } = await searchMemory(
      { scope: 'global', query: '部署门禁' },
      {
        resolveGlobalMemory: async () => ({
          getRelevantMemories: async () => [
            {
              id: 'mem-global-1',
              content: '部署前先跑门禁',
              createdAt: new Date('2026-01-01T00:00:00.000Z'),
              metadata: { type: 'decision', name: '部署门禁' },
            },
          ],
        }),
      }
    );

    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe('mem-global-1');
  });

  it('格式化结果始终显示稳定 id，并保留摘要/原始对话前缀', () => {
    const text = formatMemorySearchResults([
      {
        id: 'mem-summary',
        content: '阶段摘要正文',
        metadata: {
          type: 'session_summary',
          name: '阶段摘要',
          sessionId: 'session-1',
        },
      },
      {
        id: 'mem-raw',
        content: '原始对话正文',
        metadata: { name: '原始对话', tags: ['auto-extracted'] },
      },
      {
        id: 'mem-plain',
        content: '普通记忆正文',
        metadata: { name: '普通记忆', type: 'user_fact' },
      },
    ]);

    expect(text).toContain('id: mem-summary');
    expect(text).toContain('id: mem-raw');
    expect(text).toContain('id: mem-plain');
    expect(text).toContain('[会话阶段摘要 · 会话 session-1]');
    expect(text).toContain('[原始对话摘录（优先参考上面的阶段摘要）]');
    expect(text).toContain('阶段摘要');
    expect(text).toContain('原始对话');
    expect(text).toContain('普通记忆');
  });

  it('结果 id 可回读（memory_search → memory_read 往返）', async () => {
    const manager = new MemoryManagerImpl(makeDir());
    const created = await manager.createMemory({
      content: '部署前先跑门禁，这是稳定可检索的记忆内容',
      metadata: createMemoryMetadata({
        name: '部署门禁',
        description: '发布前检查',
        type: 'decision',
      }),
    });

    const { hits } = await searchMemory(
      { scope: 'global', query: '部署前先跑门禁' },
      { resolveGlobalMemory: async () => manager }
    );
    const hit = hits.find((item) => item.content === created.content);
    expect(hit).toBeDefined();
    expect(hit?.id).toBe(created.id);

    const text = formatMemorySearchResults(
      hits.map((item) => ({
        id: item.id ?? '',
        content: item.content,
        metadata: {
          type: item.type,
          name: item.name,
          sessionId: item.sessionId,
          tags: item.tags,
        },
      }))
    );
    expect(text).toContain(`id: ${created.id}`);

    const readBack = await manager.getMemory(created.id);
    expect(readBack?.id).toBe(created.id);
    expect(readBack?.content).toBe(created.content);
  });
});
