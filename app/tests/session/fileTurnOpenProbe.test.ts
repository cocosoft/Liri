/** 崩溃恢复的默认轮次探针（v0.5.0：仅读内核事件）。 */
import { afterEach, describe, expect, it } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import {
  createFileTurnOpenProbe,
  setSessionGatewayKernelReadProvider,
} from '@modules/session';

function ev(
  sessionId: string,
  seq: number,
  type: string,
  data: Record<string, unknown>
): LiriEvent {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: 1_700_000_000_000 + seq * 1000,
    sessionId,
    data,
  } as unknown as LiriEvent;
}

function probeFor(eventsBySession: Map<string, LiriEvent[]>) {
  setSessionGatewayKernelReadProvider(() => ({
    readSessionEvents: async (sessionId) =>
      eventsBySession.get(sessionId) ?? null,
  }));
  return createFileTurnOpenProbe({
    sessionsRoot: '',
    worktreeHash: 'probehash',
  });
}

afterEach(() => setSessionGatewayKernelReadProvider(null));

describe('createFileTurnOpenProbe（网关默认接线）', () => {
  it('真实 turn/end 收尾 ⇒ 已闭合（false）', async () => {
    const events = new Map<string, LiriEvent[]>([
      [
        'closed',
        [
          ev('closed', 1, 'turn/start', { turn: 1 }),
          ev('closed', 2, 'turn/end', { turn: 1, finishReason: 'stop' }),
        ],
      ],
    ]);
    expect(await probeFor(events)('closed')).toBe(false);
  });

  it('只有合成 closer（synthetic=true）⇒ 仍判未闭合（true）', async () => {
    const events = new Map<string, LiriEvent[]>([
      [
        'synthetic',
        [
          ev('synthetic', 1, 'turn/start', { turn: 2 }),
          ev('synthetic', 2, 'turn/end', {
            turn: 2,
            finishReason: 'canceled',
            synthetic: true,
          }),
        ],
      ],
    ]);
    expect(await probeFor(events)('synthetic')).toBe(true);
  });

  it('只有 turn/start ⇒ 未闭合（true）', async () => {
    const events = new Map<string, LiriEvent[]>([
      ['open', [ev('open', 1, 'turn/start', { turn: 1 })]],
    ]);
    expect(await probeFor(events)('open')).toBe(true);
  });

  it('缺失内核事件 ⇒ 判已闭合（false，不产出假失败徽标）', async () => {
    expect(await probeFor(new Map())('missing')).toBe(false);
  });

  it('复位写入的 reset_by_user closer ⇒ 已闭合（false）', async () => {
    const events = new Map<string, LiriEvent[]>([
      [
        'reset',
        [
          ev('reset', 1, 'turn/start', { turn: 3 }),
          ev('reset', 2, 'turn/end', {
            turn: 3,
            finishReason: 'reset_by_user',
          }),
        ],
      ],
    ]);
    expect(await probeFor(events)('reset')).toBe(false);
  });
});
