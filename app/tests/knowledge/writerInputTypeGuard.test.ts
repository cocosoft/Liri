/**
 * Issue #1293：KnowledgeBaseWriter 非对象 entry / 非字符串 title 入参守卫。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeBaseWriter } from '@openliri/knowledge/KnowledgeBaseWriter';

let baseDir: string;
let writer: KnowledgeBaseWriter;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), 'kb-writer-input-guard-'));
  writer = new KnowledgeBaseWriter(baseDir, undefined, 3);
});

afterEach(() => {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('KnowledgeBaseWriter 入参类型守卫', () => {
  it('无效 entry/title 安全返回，不抛 TypeError；正常流程不回归', async () => {
    const r1 = await writer.writeEntry(null as never);
    expect(r1.success).toBe(false);
    expect(r1.action).toBe('skipped');
    const r2 = await writer.writeEntry({} as never);
    expect(r2.success).toBe(false);

    const created = await writer.writeEntry({
      title: 'Doc',
      content: 'v0',
      category: 'c',
      tags: [],
      source: 'manual',
    });
    expect(created.success).toBe(true);
    await writer.writeEntry({
      title: 'Doc',
      content: 'v1',
      category: 'c',
      tags: [],
      source: 'manual',
    });
    const snapshots = await writer.listSnapshots('Doc');
    expect(snapshots).toHaveLength(1);
    expect(await writer.listSnapshots(123 as never)).toEqual([]);
    expect(
      await writer.restoreSnapshot(123 as never, 'snapshot_x.md')
    ).toBeNull();
    const restored = await writer.restoreSnapshot('Doc', snapshots[0]!);
    expect(restored).toContain('v0');
  });
});
