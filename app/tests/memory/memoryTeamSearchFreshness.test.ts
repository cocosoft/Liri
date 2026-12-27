/**
 * GitHub #191：团队记忆文件由同步任务直接增删后，团队检索无需重启即可见最新内容。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setUserDataDirOverride } from '@openliri/infra/environment';
import { resolveTeamMemoryDir } from '@openliri/infra/environment/paths';
import { searchMemory } from '@openliri/infra/memory/services/MemorySearchService';

const dirs: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'memory-team-search-'));
  dirs.push(root);
  setUserDataDirOverride(root);
  return root;
}

function writeTeamMemory(id: string, content: string): string {
  const dir = resolveTeamMemoryDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.md`);
  writeFileSync(
    path,
    [
      '---',
      `id: ${id}`,
      `name: ${id}`,
      'type: decision',
      'createdAt: 2026-01-01T00:00:00.000Z',
      'updatedAt: 2026-01-01T00:00:00.000Z',
      '---',
      '',
      content,
      '',
    ].join('\n'),
    'utf-8'
  );
  return path;
}

afterEach(() => {
  setUserDataDirOverride(null);
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('团队记忆检索刷新（#191）', () => {
  it('同步新增/删除文件后再次 team 搜索即时生效', async () => {
    makeRoot();
    writeTeamMemory('team-a', 'team alpha decision content');

    const first = await searchMemory({ scope: 'team', query: 'alpha' });
    expect(first.hits.map((h) => h.id)).toContain('team-a');

    const pathB = writeTeamMemory('team-b', 'team beta decision content');
    const second = await searchMemory({ scope: 'team', query: 'beta' });
    expect(second.hits.map((h) => h.id)).toContain('team-b');

    // 删除 B：下一次搜索不得再召回
    rmSync(pathB, { force: true });
    const third = await searchMemory({ scope: 'team', query: 'beta' });
    expect(third.hits.map((h) => h.id)).not.toContain('team-b');
  });
});
