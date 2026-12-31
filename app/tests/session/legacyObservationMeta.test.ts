/**
 * legacy 会话轻量 observation meta：不构建完整 EventLog snapshot/事件数组。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { SessionMessagesRead } from '@openliri/service/runtime/api/sessionMessagesRead';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 清理失败不影响断言
    }
  }
});

function line(seq: number, content: string): string {
  return (
    JSON.stringify({
      type: 'user/message',
      schemaVersion: 1,
      seq,
      time: 1700000000000 + seq,
      sessionId: 's-legacy-meta',
      data: { content, messageId: `u${seq}` },
    }) + '\n'
  );
}

describe('SessionMessagesRead.getLegacyObservationMeta', () => {
  test('轻量计数且不构建完整事件快照', async () => {
    const root = mkdtempSync(join(tmpdir(), 'legacy-meta-'));
    dirs.push(root);
    const sessionDir = join(root, 'default', 's-legacy-meta');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, 'events.jsonl'),
      line(1, 'a') + line(2, 'b') + line(3, 'c'),
      'utf-8'
    );
    const log = new EventLogStorage('s-legacy-meta', 'default', root);
    const reader = new SessionMessagesRead({
      getChatManager: () =>
        ({
          _getOrCreateEventLog: () => log,
        }) as never,
      getSessionManager: () =>
        ({
          getSession: () => ({ id: 's-legacy-meta', metadata: {} }),
        }) as never,
      getFilterDeletedRanges: () => (_sid, messages) => messages,
    });
    const meta = await reader.getLegacyObservationMeta('s-legacy-meta');
    expect(meta).toEqual({
      sessionId: 's-legacy-meta',
      generation: 1,
      lastSeq: 3,
      eventCount: 3,
      eventRevision: '1:3:3',
    });
    const state = log as unknown as { eventsSnapshot: unknown };
    expect(state.eventsSnapshot).toBeNull();
  });
});
