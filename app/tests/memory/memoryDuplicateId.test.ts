/**
 * GitHub #166：同 id 多目录重复文件的读取/去重/删除语义。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';

const dirs: string[] = [];
const stores: MemoryStoreImpl[] = [];

function makeStore(): { dir: string; store: MemoryStoreImpl } {
  const dir = mkdtempSync(join(tmpdir(), 'memory-duplicate-id-'));
  dirs.push(dir);
  const store = new MemoryStoreImpl(dir, join(dir, 'app.db'));
  stores.push(store);
  return { dir, store };
}

function renderMemory(id: string, content: string, updatedAt: string): string {
  return [
    '---',
    `id: ${id}`,
    `name: ${id}`,
    'description: dup',
    'type: decision',
    `createdAt: '2026-01-01T00:00:00.000Z'`,
    `updatedAt: '${updatedAt}'`,
    '---',
    '',
    content,
    '',
  ].join('\n');
}

afterEach(async () => {
  while (stores.length > 0)
    await stores
      .pop()!
      .close()
      .catch(() => {});
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('同 id 多目录重复文件（#166）', () => {
  it('list 按 id 去重；读取选择 mtime 最新副本；删除清理全部副本', async () => {
    const { dir, store } = makeStore();
    const globalPath = join(dir, 'global', 'dup.md');
    const sessionPath = join(dir, 'sessions', 's1', 'dup.md');
    mkdirSync(join(dir, 'global'), { recursive: true });
    mkdirSync(join(dir, 'sessions', 's1'), { recursive: true });
    writeFileSync(
      globalPath,
      renderMemory('dup', 'global 旧副本', '2026-01-02T00:00:00.000Z'),
      'utf-8'
    );
    writeFileSync(
      sessionPath,
      renderMemory('dup', 'session 新副本', '2026-03-01T00:00:00.000Z'),
      'utf-8'
    );
    utimesSync(
      globalPath,
      new Date('2026-01-02T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z')
    );
    utimesSync(
      sessionPath,
      new Date('2026-03-01T00:00:00.000Z'),
      new Date('2026-03-01T00:00:00.000Z')
    );

    expect(await store.listMemories()).toEqual(['dup']);
    expect((await store.readMemory('dup'))?.content).toBe('session 新副本');

    await store.deleteMemory('dup');
    expect(existsSync(globalPath)).toBe(false);
    expect(existsSync(sessionPath)).toBe(false);
    expect(await store.listMemories()).toEqual([]);
  });

  it('archive 归档时清理所有重复副本', async () => {
    const { dir, store } = makeStore();
    const globalPath = join(dir, 'global', 'dup2.md');
    const sessionPath = join(dir, 'sessions', 's2', 'dup2.md');
    mkdirSync(join(dir, 'global'), { recursive: true });
    mkdirSync(join(dir, 'sessions', 's2'), { recursive: true });
    writeFileSync(
      globalPath,
      renderMemory('dup2', 'global', '2026-01-02T00:00:00.000Z'),
      'utf-8'
    );
    writeFileSync(
      sessionPath,
      renderMemory('dup2', 'session', '2026-03-01T00:00:00.000Z'),
      'utf-8'
    );

    expect(await store.archiveMemory('dup2')).toBe(true);
    expect(existsSync(globalPath)).toBe(false);
    expect(existsSync(sessionPath)).toBe(false);
  });
});
