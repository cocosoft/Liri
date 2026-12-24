/**
 * P1-14：当前会话指针持久化（重启后临时会话清扫仍能保护当前临时会话）。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  readCurrentSessionPointer,
  saveCurrentSessionPointer,
} from '../../src/chat/manager/currentSessionPointer';
import { sweepStaleTemporarySessions } from '../../src/chat/manager/temporarySessionSweep';

let dir: string;

afterEach(() => {
  delete process.env.LIRI_DATA_DIR;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('currentSessionPointer（P1-14）', () => {
  it('按 principalKey 持久化/读取/清除，重启（重新读盘）后仍可恢复', () => {
    dir = mkdtempSync(join(tmpdir(), 'cur-ptr-'));
    process.env.LIRI_DATA_DIR = dir;

    saveCurrentSessionPointer('local:local', 'sess-temp-1');
    saveCurrentSessionPointer('acme:alice', 'sess-a');

    expect(readCurrentSessionPointer('local:local')).toBe('sess-temp-1');
    expect(readCurrentSessionPointer('acme:alice')).toBe('sess-a');

    saveCurrentSessionPointer('local:local', null);
    expect(readCurrentSessionPointer('local:local')).toBeUndefined();
    expect(readCurrentSessionPointer('acme:alice')).toBe('sess-a');
  });

  it('清扫使用持久化指针作为 current 时，超 TTL 的当前临时会话不被回收', async () => {
    dir = mkdtempSync(join(tmpdir(), 'cur-ptr-sweep-'));
    process.env.LIRI_DATA_DIR = dir;
    saveCurrentSessionPointer('local:local', 'current-temp');
    const currentId = readCurrentSessionPointer('local:local');

    const deleted: string[] = [];
    const now = Date.UTC(2026, 11, 22);
    const stats = await sweepStaleTemporarySessions({
      listSessions: async () => [
        {
          id: 'current-temp',
          updatedAt: new Date(now - 72 * 60 * 60 * 1000),
          metadata: { temporary: true },
        },
        {
          id: 'stale-temp',
          updatedAt: new Date(now - 72 * 60 * 60 * 1000),
          metadata: { temporary: true },
        },
      ],
      getCurrentSessionId: () => currentId,
      deleteSession: async (id) => {
        deleted.push(id);
      },
      now: () => now,
    });

    expect(deleted).toEqual(['stale-temp']);
    expect(stats.kept).toBe(1);
  });
});
