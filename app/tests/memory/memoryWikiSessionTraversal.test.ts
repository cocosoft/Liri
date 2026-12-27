/**
 * GitHub #960：MemoryWikiService 拒绝未校验 sessionId 的路径穿越链接。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rebuildMemoryWiki } from '@openliri/infra/memory/services/MemoryWikiService';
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

function makeMemory(id: string, sessionId?: string): Memory {
  const now = new Date('2026-01-01T00:00:00Z');
  return {
    id,
    content: 'content',
    metadata: {
      name: id,
      description: '',
      type: 'decision',
      sessionId,
      createdAt: now,
      updatedAt: now,
    },
    createdAt: now,
    updatedAt: now,
  };
}

describe('wiki sessionId 路径穿越（#960）', () => {
  it('不安全 sessionId 目标即使存在外部文件也不写链接并计入 droppedLinks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-wiki-traversal-'));
    dirs.push(root);
    const memoryDir = join(root, 'memory');
    mkdirSync(join(memoryDir, 'global'), { recursive: true });
    mkdirSync(join(root, 'outside'), { recursive: true });
    writeFileSync(join(root, 'outside', 'm1.md'), 'outside file');

    const report = await rebuildMemoryWiki(memoryDir, [
      makeMemory('m1', '../../outside'),
    ]);
    expect(report.droppedLinks).toBe(1);
    expect(report.entries).toBe(0);
    const page = readFileSync(
      join(memoryDir, 'global', 'wiki', 'decision.md'),
      'utf-8'
    );
    expect(page).not.toContain('outside/m1.md');
    expect(page).not.toContain('../../sessions');
  });

  it('合法 sessionId 仍正常写会话链接', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-wiki-session-ok-'));
    dirs.push(root);
    const memoryDir = join(root, 'memory');
    mkdirSync(join(memoryDir, 'sessions', 'sess-1'), { recursive: true });
    writeFileSync(join(memoryDir, 'sessions', 'sess-1', 'm1.md'), '# m1');

    const report = await rebuildMemoryWiki(memoryDir, [
      makeMemory('m1', 'sess-1'),
    ]);
    expect(report.droppedLinks).toBe(0);
    expect(report.entries).toBe(1);
    const page = readFileSync(
      join(memoryDir, 'global', 'wiki', 'decision.md'),
      'utf-8'
    );
    expect(page).toContain('../../sessions/sess-1/m1.md');
  });
});
