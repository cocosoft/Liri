/**
 * GitHub #708：知识文件 CRLF frontmatter 同步后元数据正确且正文不含 frontmatter。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncKnowledgeFiles } from '@openliri/infra/memory/consolidation/MemoryDreamService';
import type { Memory } from '@openliri/infra/memory/types/Memory';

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

describe('知识文件 CRLF frontmatter 同步（#708）', () => {
  it('title/type/tags 解析正确且正文不含 frontmatter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-dream-crlf-'));
    dirs.push(root);
    const knowledgeDir = join(root, 'knowledge');
    const lastSyncFilePath = join(root, 'last-sync.json');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(knowledgeDir, { recursive: true });
    writeFileSync(
      join(knowledgeDir, 'note.md'),
      [
        '---',
        'title: CRLF Title',
        'type: project',
        'tags: ["alpha","beta"]',
        '---',
        'This is body content long enough.',
      ].join('\r\n'),
      'utf-8'
    );

    const created: Array<Omit<Memory, 'id' | 'createdAt' | 'updatedAt'>> = [];
    const manager = {
      createMemory: async (
        memory: Omit<Memory, 'id' | 'createdAt' | 'updatedAt'>
      ): Promise<Memory> => {
        created.push(memory);
        const now = new Date();
        return { ...memory, id: 'm1', createdAt: now, updatedAt: now };
      },
      buildMemoryIndex: async () => {},
    };

    const count = await syncKnowledgeFiles(manager, {
      knowledgeDir,
      lastSyncFilePath,
    });
    expect(count).toBe(1);
    expect(created).toHaveLength(1);
    expect(created[0].content).toBe('This is body content long enough.');
    expect(created[0].metadata.name).toContain('CRLF Title');
    expect(created[0].metadata.tags).toEqual(['alpha', 'beta']);
    expect(created[0].metadata.type).toBe('project_knowledge');
  });
});
