/**
 * Issue #746：快照恢复应发布 knowledge:changed 事件。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { globalEventBus } from '@openliri/kernel';
import { DomainSnapshotOps } from '../../src/runtime/api/domainSnapshotOps';

let home: string;
let previousOverride: string | null;

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-snapshot-event-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  const snapDir = join(root, '.knowledge-snapshots', 'Doc');
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(root, 'Doc.md'), 'current content', 'utf-8');
  writeFileSync(
    join(snapDir, 'snapshot_2026-07-12T05-30-00-000Z.md'),
    'restored content',
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

describe('快照恢复事件发布', () => {
  it('恢复成功发布 knowledge:changed updated；失败无事件', async () => {
    const events: Array<{ action: string; filePath: string }> = [];
    const sub = globalEventBus.subscribe('knowledge:changed', (payload) => {
      events.push(payload as { action: string; filePath: string });
    });
    try {
      const port = await new DomainSnapshotOps().getKnowledgeOpsPort();
      const restored = await port.restoreKnowledgeSnapshot(
        'Doc',
        'snapshot_2026-07-12T05-30-00-000Z.md'
      );
      expect(restored).toBe('restored content');
      expect(events).toHaveLength(1);
      expect(events[0]?.action).toBe('updated');
      expect(
        (events[0]?.filePath ?? '')
          .replace(/\\/g, '/')
          .endsWith('/knowledge/Doc.md')
      ).toBe(true);

      const missing = await port.restoreKnowledgeSnapshot(
        'Doc',
        'snapshot_missing.md'
      );
      expect(missing).toBeNull();
      expect(events).toHaveLength(1);
    } finally {
      sub.unsubscribe();
    }
  });
});
