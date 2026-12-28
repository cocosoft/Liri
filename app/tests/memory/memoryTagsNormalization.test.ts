/**
 * GitHub #946：frontmatter tags 标量/数组归一化为 string[]。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { MemoryScannerImpl } from '@openliri/infra/memory/scanners/MemoryScanner';
import { TeamMemoryService } from '@openliri/infra/memory/services/TeamMemoryService';
import { normalizeMemoryTags } from '@openliri/infra/memory/utils/MemoryTags';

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

describe('frontmatter tags 归一化（#946）', () => {
  it('normalizeMemoryTags 处理字符串/数组/非法标量', () => {
    expect(normalizeMemoryTags(' single ')).toEqual(['single']);
    expect(normalizeMemoryTags(123)).toEqual([]);
    expect(normalizeMemoryTags([' a ', '', 1, 'b', '  '])).toEqual(['a', 'b']);
    expect(normalizeMemoryTags(undefined)).toEqual([]);
  });

  it('readMemory/import/scanner/team 远程读取均归一化 tags', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-tags-norm-'));
    dirs.push(root);
    const memoryDir = join(root, 'memory');
    mkdirSync(join(memoryDir, 'global'), { recursive: true });
    writeFileSync(
      join(memoryDir, 'global', 'scalar.md'),
      '---\nname: Scalar\ntype: reference\ntags: single\n---\nbody\n',
      'utf-8'
    );
    writeFileSync(
      join(memoryDir, 'global', 'numeric.md'),
      '---\nname: Numeric\ntype: reference\ntags: 123\n---\nbody\n',
      'utf-8'
    );

    const store = new MemoryStoreImpl(memoryDir);
    expect((await store.readMemory('scalar'))?.metadata.tags).toEqual([
      'single',
    ]);
    expect((await store.readMemory('numeric'))?.metadata.tags).toEqual([]);

    const managerImportPath = join(root, 'import.md');
    writeFileSync(
      managerImportPath,
      '---\nid: imported\ntype: reference\ntags: single\n---\nbody\n',
      'utf-8'
    );
    await store.importMemoryFromMarkdown(managerImportPath);
    expect((await store.readMemory('imported'))?.metadata.tags).toEqual([
      'single',
    ]);

    const scanner = new MemoryScannerImpl();
    expect(
      (await scanner.parseMemoryFile(join(memoryDir, 'global', 'scalar.md')))
        ?.metadata.tags
    ).toEqual(['single']);

    const teamDir = join(root, 'team');
    mkdirSync(teamDir, { recursive: true });
    writeFileSync(
      join(teamDir, 'team-note.md'),
      '---\nname: Team\ntype: reference\ntags: single\n---\nbody\n',
      'utf-8'
    );
    const teamService = new TeamMemoryService({} as never, {
      teamMemoryDir: teamDir,
      teamId: 'team-1',
      enabled: false,
    });
    const readRemote = (
      teamService as unknown as {
        readRemoteTeamMemories(): Array<{ metadata: { tags?: string[] } }>;
      }
    ).readRemoteTeamMemories();
    expect(readRemote[0]?.metadata.tags).toEqual(['single']);
  });
});
