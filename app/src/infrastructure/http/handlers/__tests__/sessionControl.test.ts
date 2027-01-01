/**
 * Phase 1：Host-wide session/control（baseline + 增量/删除帧）单测。
 */
import { beforeEach, describe, expect, it } from 'bun:test';
import {
  __resetSessionControlForTest,
  buildSessionControlBaseline,
  flushSessionControlPending,
  notifySessionControl,
  type SessionControlSource,
} from '../sessionControl';
import { onSseBroadcast } from '../../LocalHTTPServiceSSE';
import {
  __resetAttachHubForTest,
  beginRun,
} from '../streamAttachHub';

const SID_A = 'session_control_a';
const SID_B = 'session_control_b';

function makeSource(
  overrides: Partial<SessionControlSource> = {}
): SessionControlSource {
  return {
    listLiteSessions: async () => [
      {
        id: SID_A,
        title: '会话 A',
        status: 'active',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
      {
        id: SID_B,
        title: '会话 B',
        status: 'requires_action',
        updatedAt: '2027-01-01T00:00:01.000Z',
      },
    ],
    getSession: async (sessionId) => ({
      status: sessionId === SID_B ? 'requires_action' : 'active',
      title: `会话 ${sessionId}`,
      updatedAt: '2027-01-01T00:00:02.000Z',
    }),
    isSessionStreaming: (sessionId) => sessionId === SID_A,
    getActiveStreamSessionIds: () => [SID_A],
    ...overrides,
  };
}

let frames: Array<Record<string, unknown>> = [];
let stopObserver: (() => void) | null = null;

beforeEach(() => {
  __resetSessionControlForTest();
  __resetAttachHubForTest();
  frames = [];
  stopObserver?.();
  stopObserver = onSseBroadcast((event, data) => {
    if (event === 'session:control') frames.push(data);
  });
});

describe('session/control baseline（Phase 1）', () => {
  it('合并轻量会话列表与活跃流：streaming/attachable/status/待审批同源', async () => {
    const baseline = await buildSessionControlBaseline(makeSource());
    expect(baseline.frame).toBe('baseline');
    expect(typeof baseline.epoch).toBe('string');
    const sessions = baseline.sessions as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(2);
    const a = sessions.find((s) => s.sessionId === SID_A)!;
    const b = sessions.find((s) => s.sessionId === SID_B)!;
    expect(a.streaming).toBe(true);
    expect(a.attachable).toBe(false);
    expect(a.status).toBe('active');
    expect(b.status).toBe('requires_action');
    expect(b.pendingApproval).toBe(true);
    expect(a.revision).toBe(baseline.revision);
  });

  it('活跃 attach run 但 abortController 尚未登记 ⇒ streaming 仍为 true（不误报空闲）', async () => {
    const run = beginRun(SID_A, 'run-before-controller');
    try {
      const baseline = await buildSessionControlBaseline(
        makeSource({
          listLiteSessions: async () => [],
          isSessionStreaming: () => false,
          getActiveStreamSessionIds: () => [],
        })
      );
      const sessions = baseline.sessions as Array<Record<string, unknown>>;
      const entry = sessions.find((s) => s.sessionId === SID_A)!;
      expect(entry.streaming).toBe(true);
      expect(entry.attachable).toBe(true);
      expect(entry.runId).toBe('run-before-controller');
    } finally {
      run.end({ status: 'done' });
    }
  });
});

describe('session/control 增量帧（Phase 1）', () => {
  it('update 帧随会话状态变化广播，revision 递增', async () => {
    let streaming = false;
    const dynamicSource = makeSource({
      isSessionStreaming: () => streaming,
    });
    notifySessionControl(SID_A, { source: dynamicSource });
    await flushSessionControlPending();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      frame: 'update',
      session: { sessionId: SID_A, streaming: false },
    });
    expect(typeof frames[0].epoch).toBe('string');

    streaming = true;
    notifySessionControl(SID_A, { source: dynamicSource });
    await flushSessionControlPending();
    expect(frames).toHaveLength(2);
    const first = frames[0].session as Record<string, unknown>;
    const second = frames[1].session as Record<string, unknown>;
    expect(second.streaming).toBe(true);
    expect(Number(second.revision)).toBeGreaterThan(Number(first.revision));
  });

  it('remove 帧广播删除事件', async () => {
    notifySessionControl(SID_B, { remove: true });
    await flushSessionControlPending();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({
      frame: 'remove',
      sessionId: SID_B,
    });
  });
});
