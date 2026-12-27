/**
 * Issue #1074：同一毫秒内创建多个快照不应文件名碰撞覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;
let isoSpy: ReturnType<typeof spyOn> | undefined;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-snapshot-same-ms-'));
  isoSpy = spyOn(Date.prototype, 'toISOString').mockReturnValue(
    '2026-12-27T00:00:00.000Z'
  );
});

afterEach(() => {
  isoSpy?.mockRestore();
  isoSpy = undefined;
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter 同毫秒快照唯一性', () => {
  it('同毫秒连续更新保留 maxSnapshots 个历史版本且最新在前', async () => {
    const writer = new KnowledgeBaseWriter(baseDir, undefined, 3);
    for (let i = 0; i <= 4; i++) {
      const result = await writer.writeEntry({
        title: 'Doc',
        content: `body ${i}`,
        category: 'test',
        tags: [],
        source: 'manual',
      });
      expect(result.success).toBe(true);
    }
    const snapshots = await writer.listSnapshots('Doc');
    expect(snapshots).toHaveLength(3);
    const contents = snapshots.map((name) =>
      readFileSync(join(writer.getSnapshotDir('Doc'), name), 'utf-8')
    );
    expect(contents[0]).toContain('body 3');
    expect(contents[1]).toContain('body 2');
    expect(contents[2]).toContain('body 1');
    const restored = await writer.restoreSnapshot('Doc', snapshots[0]!);
    expect(restored).toContain('body 3');
  });
});
