/**
 * 阶段 P2：事件流重建检查点投影测试。
 */
import { describe, expect, test } from 'bun:test';
import { DataSessionStatus } from '@openliri/kernel';
import { deriveKernelCheckpointFromEvents } from '@modules/session/kernel/SessionCheckpointProjection';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-cp'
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

describe('事件重建检查点投影（P2）', () => {
  test('完整事件流派生消息/标题/工作目录/状态/kernelLastSeq', () => {
    const events: LiriEvent[] = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'hi', messageId: 'u1' }),
      ev(3, 'assistant/text', { content: 'hello', messageId: 'a1' }),
      ev(4, 'session/title', { title: 'Checkpoint Title', source: 'final' }),
      ev(5, 'session/workspace_changed', {
        workspacePath: '/tmp/ws',
        source: 'session',
        effectiveCwd: '/tmp/ws',
      }),
      ev(6, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const cp = deriveKernelCheckpointFromEvents(events, {
      checkpointId: 'cp-1',
      label: 'manual',
      createdAt: 12345,
      metadata: { abortRecovery: true },
    });
    expect(cp.id).toBe('cp-1');
    expect(cp.sessionId).toBe('s-cp');
    expect(cp.createdAt).toBe(12345);
    expect(cp.state).toBe(DataSessionStatus.IDLE);
    expect(cp.messages.map((m) => [m.id, m.role, m.content])).toEqual([
      ['u1', 'user', 'hi'],
      ['a1', 'assistant', 'hello'],
    ]);
    expect(cp.metadata).toMatchObject({
      title: 'Checkpoint Title',
      workspacePath: '/tmp/ws',
      kernelLastSeq: 6,
      messageCount: 2,
      roundCount: 1,
      abortRecovery: true,
    });
  });

  test('打开/挂起状态映射到 RUNNING/REQUIRES_ACTION', () => {
    const open = deriveKernelCheckpointFromEvents(
      [
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'user/message', { content: 'hi', messageId: 'u1' }),
      ],
      { checkpointId: 'cp-open' }
    );
    expect(open.state).toBe(DataSessionStatus.RUNNING);

    const suspended = deriveKernelCheckpointFromEvents(
      [
        ev(1, 'turn/start', { turn: 1 }),
        ev(2, 'session/suspension', {
          phase: 'suspended',
          turn: 1,
          terminationReason: 'awaiting_approval',
        }),
      ],
      { checkpointId: 'cp-susp' }
    );
    expect(suspended.state).toBe(DataSessionStatus.REQUIRES_ACTION);
    expect(suspended.metadata.kernelLastSeq).toBe(2);
  });

  test('空事件流返回空检查点（IDLE）', () => {
    const cp = deriveKernelCheckpointFromEvents([], {
      checkpointId: 'cp-empty',
      createdAt: 1,
    });
    expect(cp.messages).toEqual([]);
    expect(cp.state).toBe(DataSessionStatus.IDLE);
    expect(cp.metadata.kernelLastSeq).toBe(0);
  });
});
