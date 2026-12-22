/**
 * 阶段 P2：L2 会话面投影 + 只读恢复规划/写句柄应用。
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonlSessionPersistence } from '@modules/session/kernel/JsonlSessionPersistence';
import { deriveSessionSurface } from '@modules/session/kernel/SessionSurfaceProjection';
import {
  planInterruptedTurnRecovery,
  recoverInterruptedTurns,
} from '@modules/session/kernel/SessionRecovery';
import type { LiriEvent } from '@modules/session/types/events';

const roots: string[] = [];
function newRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kernel-surface-recovery-'));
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
  sessionId = 's1'
): LiriEvent {
  return {
    type,
    seq,
    time: 1700000000000 + seq,
    sessionId,
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

describe('L2 会话面投影（P2）', () => {
  test('surface/log-only 分类筛选与消息派生', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'hi', messageId: 'u1' }),
      ev(3, 'assistant/text', { content: 'hello', messageId: 'a1' }),
      ev(4, 'context/steering', { text: 'steer', source: 'user' }),
      ev(5, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const projection = deriveSessionSurface(events);
    expect(projection.surfaceEvents.map((e) => e.type)).toEqual([
      'turn/start',
      'user/message',
      'assistant/text',
      'turn/end',
    ]);
    expect(projection.logOnlyEvents.map((e) => e.type)).toEqual([
      'context/steering',
    ]);
    expect(projection.logOnlyCount).toBe(1);
    const roles = projection.messages.map((m) => m.role);
    expect(roles).toContain('user');
    expect(roles).toContain('assistant');
  });

  test('仅 log-only 事件不产生消息面事件', () => {
    const events: LiriEvent[] = [
      ev(1, 'metric/timing', { name: 'x', durationMs: 1 }),
      ev(2, 'session/wake', { kind: 'sleep' }),
    ];
    const projection = deriveSessionSurface(events);
    expect(projection.surfaceEvents).toEqual([]);
    expect(projection.logOnlyCount).toBe(2);
    expect(projection.messages).toEqual([]);
  });
});

describe('只读恢复规划与写句柄应用（P2）', () => {
  test('未闭合未挂起 turn ⇒ 规划一个 synthetic canceled closer', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'hi', messageId: 'u1' }),
    ];
    const plan = planInterruptedTurnRecovery(events, { now: 999 });
    expect(plan).toEqual([
      {
        type: 'turn/end',
        time: 999,
        data: {
          turn: 1,
          finishReason: 'canceled',
          synthetic: true,
          terminationReason: 'interrupted',
        },
      },
    ]);
  });

  test('挂起中的未闭合 turn 不补 closer', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
    ];
    expect(planInterruptedTurnRecovery(events)).toEqual([]);
  });

  test('已闭合 turn 不再规划', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    expect(planInterruptedTurnRecovery(events)).toEqual([]);
  });

  test('recoverInterruptedTurns：读侧不改盘、追加 closer 后幂等为空', async () => {
    const root = newRoot();
    const port = new JsonlSessionPersistence(root);
    const writer = await port.openForWrite('s-recover');
    await writer.append({
      type: 'turn/start',
      time: 1,
      data: { turn: 1 },
      schemaVersion: 1,
    });
    await writer.append({
      type: 'user/message',
      time: 2,
      data: { content: 'hi', messageId: 'u1' },
      schemaVersion: 1,
    });
    await writer.close();

    const target = join(root, 's_s-recover', 'events.jsonl');
    const before = await Bun.file(target).text();

    // 只读扫描不写盘
    const reader = await port.openReadOnly('s-recover');
    const scanned: LiriEvent[] = [];
    for await (const e of reader.readAll()) scanned.push(e);
    expect(scanned.length).toBe(2);
    expect(await Bun.file(target).text()).toBe(before);

    const r1 = await recoverInterruptedTurns(port, 's-recover', { now: 100 });
    expect(r1.planned).toBe(1);
    expect(r1.appended).toBe(1);

    const reader2 = await port.openReadOnly('s-recover');
    const events2: LiriEvent[] = [];
    for await (const e of reader2.readAll()) events2.push(e);
    expect(events2.length).toBe(3);
    expect(events2[2].type).toBe('turn/end');
    expect(events2[2].data).toMatchObject({
      turn: 1,
      finishReason: 'canceled',
      synthetic: true,
    });

    // 幂等：再次恢复不应追加第二个 closer
    const r2 = await recoverInterruptedTurns(port, 's-recover', { now: 200 });
    expect(r2).toEqual({ planned: 0, appended: 0, results: [] });
  });
});
