import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import { MAX_EVENT_BYTES } from '@modules/session/storage/eventSizeGuard';
import type { LiriEvent } from '@modules/session/types/events';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeStorage(sessionId: string) {
  const root = mkdtempSync(join(tmpdir(), 'evtlog-size-'));
  dirs.push(root);
  mkdirSync(join(root, 'default', sessionId), { recursive: true });
  return {
    root,
    storage: new EventLogStorage(sessionId, 'default', root),
  };
}

function event(content: string): LiriEvent {
  return {
    type: 'user/message',
    schemaVersion: 1,
    seq: 0,
    time: Date.now(),
    sessionId: 's1',
    data: { content, messageId: 'm1' },
  } as LiriEvent;
}

describe('Phase 40：事件写入单事件体量上限', () => {
  it('超过 MAX_EVENT_BYTES 的事件拒收，不写盘且不推进 seq', async () => {
    const { root, storage } = makeStorage('s1');
    const ok = await storage.append(event('hello'));
    expect(ok.ok).toBe(true);
    const before = readFileSync(
      join(root, 'default', 's1', 'events.jsonl'),
      'utf8'
    );

    const rejected = await storage.append(
      event('x'.repeat(MAX_EVENT_BYTES + 1))
    );
    expect(rejected).toMatchObject({
      ok: false,
      reason: 'event-too-large',
    });
    expect(rejected.tailSeq).toBe(1);
    const after = readFileSync(
      join(root, 'default', 's1', 'events.jsonl'),
      'utf8'
    );
    expect(after).toBe(before);

    const next = await storage.append(event('after'));
    expect(next).toMatchObject({ ok: true });
    expect(next.tailSeq).toBe(2);
  });
});
