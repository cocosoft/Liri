/**
 * GitHub #679：readMemory 可选日期非法 frontmatter 回退 undefined。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStoreImpl } from '@openliri/infra/memory/stores/MemoryStore';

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

describe('readMemory 可选非法日期（#679）', () => {
  it('非法 expiresAt/verifiedAt/ruleNote.testedAt 置 undefined，不产生 Invalid Date', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-read-optional-date-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'global'), { recursive: true });
    writeFileSync(
      join(dir, 'global', 'opt.md'),
      [
        '---',
        'name: Optional Dates',
        'type: user_fact',
        'createdAt: 2026-01-01T00:00:00.000Z',
        'expiresAt: nope',
        'verifiedAt: nope',
        'ruleNote:',
        '  rule: test',
        '  testedAt: nope',
        '---',
        'body',
      ].join('\n'),
      'utf-8'
    );

    const store = new MemoryStoreImpl(dir);
    const memory = await store.readMemory('opt');
    expect(memory).not.toBeNull();
    expect(Number.isNaN(memory!.createdAt.getTime())).toBe(false);
    expect(memory!.metadata.expiresAt).toBeUndefined();
    expect(memory!.metadata.verifiedAt).toBeUndefined();
    expect(memory!.metadata.ruleNote?.testedAt).toBeUndefined();
  });
});
