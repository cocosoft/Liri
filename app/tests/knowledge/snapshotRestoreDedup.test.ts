/**
 * Issue #228：restoreSnapshot 恢复后去重索引与事件 action 需一致。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-snapshot-dedup-'));
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function entry(title: string, content: string) {
  return {
    title,
    content,
    category: 'test',
    tags: [],
    source: 'manual',
  };
}

describe('restoreSnapshot 去重与事件一致性', () => {
  it('恢复旧快照后 dedup 反映恢复内容，事件为 updated', async () => {
    const events: Array<{ action: string; filePath: string }> = [];
    const bus = {
      publish: (
        _name: string,
        payload: { action: string; filePath: string }
      ) => {
        events.push(payload);
      },
    };
    const writer = new KnowledgeBaseWriter(baseDir, bus as never);

    await writer.writeEntry(entry('Doc', 'old body unique'));
    await writer.writeEntry(entry('Doc', 'new body unique'));
    const snapshots = await writer.listSnapshots('Doc');
    expect(snapshots.length).toBeGreaterThan(0);
    const restored = await writer.restoreSnapshot('Doc', snapshots[0]!);
    expect(restored).toContain('old body unique');

    expect(events[events.length - 1]?.action).toBe('updated');

    const dup = await writer.writeEntry(entry('Other', 'old body unique'));
    expect(dup.success).toBe(false);
    expect(dup.action).toBe('skipped');
    expect(existsSync(join(baseDir, 'Other.md'))).toBe(false);

    const third = await writer.writeEntry(entry('Third', 'new body unique'));
    expect(third.success).toBe(true);
    expect(third.action).toBe('created');
    expect(existsSync(join(baseDir, 'Third.md'))).toBe(true);
  });
});
