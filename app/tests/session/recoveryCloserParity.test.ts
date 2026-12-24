/**
 * Task 12：旧 EventLogRepair 与 kernel SessionRecovery 的崩溃 closer 语义一致性。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { planInterruptedTurnRecovery } from '@modules/session/kernel/SessionRecovery';
import { EventLogStorage } from '@modules/session/storage/EventLogStorage';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-closer-parity-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length > 0) {
    const dir = roots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // @ignore-catch — 临时目录清理失败不影响断言
    }
  }
});

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-parity'
): LiriEvent {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    data: data as never,
  } as LiriEvent;
}

async function legacyClosers(
  sessionId: string,
  events: LiriEvent[]
): Promise<Array<{ type: string; data: unknown }>> {
  const root = newRoot();
  const dir = join(root, 'hash', sessionId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'events.jsonl'),
    events.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf-8'
  );
  const storage = new EventLogStorage(sessionId, 'hash', root);
  const { closers } = await storage.interruptedTurnClosers();
  return closers.map((c) => ({ type: c.type, data: c.data }));
}

describe('Task 12 崩溃恢复 closer 语义一致性', () => {
  test('开放 turn + request + 未收口 tool_call：顺序与 data 一致', async () => {
    const sid = 's-parity-full';
    const events = [
      ev(1, 'turn/start', { turn: 1 }, sid),
      ev(2, 'request/start', { callSeq: 2, reason: 'chat' }, sid),
      ev(
        3,
        'assistant/tool_call',
        {
          toolCallId: 'call_1',
          name: 'bash',
          args: {},
          messageId: 'm1',
        },
        sid
      ),
    ];
    const kernel = planInterruptedTurnRecovery(events, {
      now: 999,
      terminationReason: 'interrupted',
    }).map((e) => ({ type: e.type, data: e.data }));
    const legacy = await legacyClosers(sid, events);
    expect(kernel.map((c) => c.type)).toEqual([
      'tool/result',
      'request/end',
      'turn/end',
    ]);
    expect(legacy).toEqual(kernel);
  });

  test('仅遗留 request（turn 已关闭）：双方都补 request/end 且携带原 turn', async () => {
    const sid = 's-parity-request';
    const events = [
      ev(1, 'turn/start', { turn: 3 }, sid),
      ev(2, 'request/start', { callSeq: 2, reason: 'chat' }, sid),
      ev(
        3,
        'turn/end',
        { turn: 3, finishReason: 'canceled', synthetic: true },
        sid
      ),
    ];
    const kernel = planInterruptedTurnRecovery(events, { now: 999 }).map(
      (e) => ({ type: e.type, data: e.data })
    );
    const legacy = await legacyClosers(sid, events);
    expect(kernel).toEqual([
      {
        type: 'request/end',
        data: { outcome: 'aborted', requestId: 2, turn: 3 },
      },
    ]);
    expect(legacy).toEqual(kernel);
  });

  test('挂起 turn + request：双方都不产 closer', async () => {
    const sid = 's-parity-suspended';
    const events = [
      ev(1, 'turn/start', { turn: 2 }, sid),
      ev(2, 'request/start', { callSeq: 2, reason: 'chat' }, sid),
      ev(
        3,
        'session/suspension',
        {
          phase: 'suspended',
          turn: 2,
          terminationReason: 'awaiting_approval',
        },
        sid
      ),
    ];
    expect(planInterruptedTurnRecovery(events)).toEqual([]);
    expect(await legacyClosers(sid, events)).toEqual([]);
  });
});
