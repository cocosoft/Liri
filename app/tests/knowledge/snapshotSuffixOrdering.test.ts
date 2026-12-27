/**
 * Issue #1221：同毫秒 10+ 快照后缀零填充，排序与裁剪按创建顺序。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let dirA: string;
let dirB: string;
let isoSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  dirA = mkdtempSync(join(tmpdir(), 'kb-snapshot-order-a-'));
  dirB = mkdtempSync(join(tmpdir(), 'kb-snapshot-order-b-'));
  isoSpy = spyOn(Date.prototype, 'toISOString').mockReturnValue(
    '2026-12-27T00:00:00.000Z'
  );
});

afterEach(() => {
  isoSpy?.mockRestore();
  isoSpy = undefined;
  for (const dir of [dirA, dirB]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

async function writeVersions(writer: KnowledgeBaseWriter): Promise<void> {
  for (let i = 0; i <= 12; i++) {
    await writer.writeEntry({
      title: 'Doc',
      content: `body ${i}`,
      category: 'test',
      tags: [],
      source: 'manual',
    });
  }
}

describe('KnowledgeBaseWriter 同毫秒快照排序', () => {
  it('10+ 快照最新在前，maxSnapshots 裁剪保留最近版本', async () => {
    const writer = new KnowledgeBaseWriter(dirA, undefined, 20);
    await writeVersions(writer);
    const snapshots = await writer.listSnapshots('Doc');
    expect(snapshots).toHaveLength(12);
    const contents = snapshots.map((name) =>
      readFileSync(join(writer.getSnapshotDir('Doc'), name), 'utf-8')
    );
    expect(contents[0]).toContain('body 11');
    const indexes = contents.map((c) =>
      Number(/body (\d+)/.exec(c)?.[1] ?? -1)
    );
    for (let i = 1; i < indexes.length; i++) {
      expect(indexes[i]!).toBeLessThan(indexes[i - 1]!);
    }

    const writerB = new KnowledgeBaseWriter(dirB, undefined, 5);
    await writeVersions(writerB);
    const snapshotsB = await writerB.listSnapshots('Doc');
    expect(snapshotsB).toHaveLength(5);
    const contentsB = snapshotsB.map((name) =>
      readFileSync(join(writerB.getSnapshotDir('Doc'), name), 'utf-8')
    );
    expect(
      contentsB.map((c) => Number(/body (\d+)/.exec(c)?.[1] ?? -1))
    ).toEqual([11, 10, 9, 8, 7]);
  });
});
