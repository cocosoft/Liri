/**
 * GitHub #991：frontmatter sessionId 非法值归一化 undefined。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';
import { MemoryScannerImpl } from '@openliri/infra/memory/scanners/MemoryScanner';
import { normalizeMemorySessionId } from '@openliri/infra/memory/utils/MemorySessionId';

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

describe('frontmatter sessionId 归一化（#991）', () => {
  it('normalizeMemorySessionId 保留合法值，拒绝遍历/分隔符/空白', () => {
    expect(normalizeMemorySessionId(' sess-1 ')).toBe('sess-1');
    expect(normalizeMemorySessionId('../../outside')).toBeUndefined();
    expect(normalizeMemorySessionId('a/b')).toBeUndefined();
    expect(normalizeMemorySessionId('a\\b')).toBeUndefined();
    expect(normalizeMemorySessionId('   ')).toBeUndefined();
    expect(normalizeMemorySessionId(123)).toBeUndefined();
  });

  it('readMemory/scanner 丢弃非法 sessionId，import 遇非法 sessionId 仍成功', async () => {
    const root = mkdtempSync(join(tmpdir(), 'memory-session-norm-'));
    dirs.push(root);
    const memoryDir = join(root, 'memory');
    mkdirSync(join(memoryDir, 'global'), { recursive: true });
    writeFileSync(
      join(memoryDir, 'global', 'bad.md'),
      '---\nname: Bad\ntype: reference\nsessionId: ../../outside\n---\nbody\n',
      'utf-8'
    );
    writeFileSync(
      join(memoryDir, 'global', 'good.md'),
      '---\nname: Good\ntype: reference\nsessionId: sess-1\n---\nbody\n',
      'utf-8'
    );

    const store = new MemoryStoreImpl(memoryDir);
    expect((await store.readMemory('bad'))?.metadata.sessionId).toBeUndefined();
    expect((await store.readMemory('good'))?.metadata.sessionId).toBe('sess-1');

    const scanner = new MemoryScannerImpl();
    const badParsed = await scanner.parseMemoryFile(
      join(memoryDir, 'global', 'bad.md')
    );
    expect(badParsed?.metadata.sessionId).toBeUndefined();

    const importFile = join(root, 'import.md');
    writeFileSync(
      importFile,
      '---\nid: imported-bad\ntype: reference\nsessionId: ../../outside\n---\nbody\n',
      'utf-8'
    );
    const id = await store.importMemoryFromMarkdown(importFile);
    expect(id).toBe('imported-bad');
    const imported = await store.readMemory('imported-bad');
    expect(imported?.metadata.sessionId).toBeUndefined();
  });
});
