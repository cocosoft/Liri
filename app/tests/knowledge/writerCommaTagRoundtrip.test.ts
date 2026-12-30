/**
 * KnowledgeBaseWriter 含逗号 tag 往返与快照回归（issue #2536）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;
let writer: KnowledgeBaseWriter;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-writer-comma-tag-'));
  writer = new KnowledgeBaseWriter(baseDir);
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后交给系统清理
  }
});

describe('KnowledgeBaseWriter 含逗号 tag（issue #2536）', () => {
  it('相同内容重复写入为 skipped 且不产生快照；tag 变化仍更新', async () => {
    const entry = {
      title: 'Doc',
      content: 'body',
      category: 'c',
      tags: ['a,b'],
      source: 'manual',
    };
    const first = await writer.writeEntry(entry);
    expect(first.action).toBe('created');

    const second = await writer.writeEntry(entry);
    expect(second.action).toBe('skipped');
    expect(await writer.listSnapshots('Doc')).toEqual([]);

    const changed = await writer.writeEntry({ ...entry, tags: ['a,b', 'c'] });
    expect(changed.action).toBe('updated');
    expect((await writer.listSnapshots('Doc')).length).toBeGreaterThan(0);
  });
});
