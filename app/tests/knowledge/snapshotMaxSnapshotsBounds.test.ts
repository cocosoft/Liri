/**
 * Issue #1199：KnowledgeBaseWriter maxSnapshots NaN/Infinity 回退默认、0 不保留且不挂起。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let dir: string;
let isoSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-snapshot-max-bounds-'));
  isoSpy = spyOn(Date.prototype, 'toISOString').mockReturnValue(
    '2026-12-27T00:00:00.000Z'
  );
});

afterEach(() => {
  isoSpy?.mockRestore();
  isoSpy = undefined;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter maxSnapshots 边界', () => {
  it('NaN/Infinity 回退默认 10，0 不保留快照', async () => {
    const nanWriter = new KnowledgeBaseWriter(dir, undefined, Number.NaN);
    for (let i = 0; i <= 11; i++) {
      await nanWriter.writeEntry({
        title: 'Doc',
        content: `body ${i}`,
        category: 'test',
        tags: [],
        source: 'manual',
      });
    }
    expect(await nanWriter.listSnapshots('Doc')).toHaveLength(10);

    const dirInf = mkdtempSync(join(tmpdir(), 'kb-snapshot-inf-'));
    try {
      const infWriter = new KnowledgeBaseWriter(
        dirInf,
        undefined,
        Number.POSITIVE_INFINITY
      );
      for (let i = 0; i <= 11; i++) {
        await infWriter.writeEntry({
          title: 'Doc',
          content: `body ${i}`,
          category: 'test',
          tags: [],
          source: 'manual',
        });
      }
      expect(await infWriter.listSnapshots('Doc')).toHaveLength(10);
    } finally {
      try {
        rmSync(dirInf, { recursive: true, force: true });
      } catch {
        // Windows 临时目录句柄释放滞后时交给系统清理
      }
    }

    const dirZero = mkdtempSync(join(tmpdir(), 'kb-snapshot-zero-'));
    try {
      const zeroWriter = new KnowledgeBaseWriter(dirZero, undefined, 0);
      await zeroWriter.writeEntry({
        title: 'Doc',
        content: 'body 0',
        category: 'test',
        tags: [],
        source: 'manual',
      });
      await zeroWriter.writeEntry({
        title: 'Doc',
        content: 'body 1',
        category: 'test',
        tags: [],
        source: 'manual',
      });
      expect(await zeroWriter.listSnapshots('Doc')).toHaveLength(0);
    } finally {
      try {
        rmSync(dirZero, { recursive: true, force: true });
      } catch {
        // Windows 临时目录句柄释放滞后时交给系统清理
      }
    }
  });
});
