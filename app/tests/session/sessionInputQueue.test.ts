import { describe, expect, it } from 'bun:test';
import {
  deriveSessionInputQueue,
  findQueuedInputByIdempotencyKey,
  nextQueuedInput,
  validateQueueTransition,
} from '../../../packages/service/src/session/kernel/SessionInputQueue';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(seq: number, data: Record<string, unknown>): LiriEvent {
  return {
    type: 'context/steering',
    seq,
    time: seq,
    sessionId: 's',
    data,
  } as LiriEvent;
}

describe('持久化运行中输入队列', () => {
  it('从 context/steering 事件派生 queued/admitted/canceled 状态，重启可重建', () => {
    const events: LiriEvent[] = [
      ev(1, {
        message: '补充输入 A',
        source: 'user',
        inputId: 'in-1',
        status: 'queued',
        createdAt: 100,
      }),
      ev(2, {
        message: '补充输入 B',
        source: 'user',
        inputId: 'in-2',
        status: 'queued',
        createdAt: 200,
      }),
      ev(3, {
        message: '补充输入 A',
        source: 'user',
        inputId: 'in-1',
        status: 'admitted',
        createdAt: 100,
      }),
      ev(4, {
        message: '补充输入 B',
        source: 'user',
        inputId: 'in-2',
        status: 'canceled',
        createdAt: 200,
      }),
    ];
    expect(deriveSessionInputQueue(events)).toEqual([
      expect.objectContaining({
        inputId: 'in-1',
        status: 'admitted',
        text: '补充输入 A',
      }),
      expect.objectContaining({
        inputId: 'in-2',
        status: 'canceled',
        text: '补充输入 B',
      }),
    ]);
    expect(nextQueuedInput(events)).toBeNull();
    expect(
      nextQueuedInput(
        events.slice(0, 1).concat([
          ev(5, {
            message: '补充输入 C',
            source: 'user',
            inputId: 'in-3',
            status: 'queued',
            createdAt: 50,
          }),
        ])
      )?.inputId
    ).toBe('in-1');
  });

  it('#2868 同一 idempotencyKey 下旧 admitted 不遮蔽新 queued 重试项', () => {
    const events: LiriEvent[] = [
      ev(1, {
        message: '重试输入',
        source: 'user',
        inputId: 'in-old',
        idempotencyKey: 'idem-1',
        status: 'admitted',
        createdAt: 100,
      }),
      ev(2, {
        message: '重试输入',
        source: 'user',
        inputId: 'in-retry',
        idempotencyKey: 'idem-1',
        status: 'queued',
        createdAt: 200,
      }),
    ];
    const found = findQueuedInputByIdempotencyKey(events, 'idem-1');
    expect(found?.inputId).toBe('in-retry');
    expect(found?.status).toBe('queued');
  });

  it('非法状态迁移被拒绝：admitted/canceled 不可再次 queued', () => {
    expect(validateQueueTransition(undefined, 'queued')).toBe(true);
    expect(validateQueueTransition('queued', 'admitted')).toBe(true);
    expect(validateQueueTransition('queued', 'canceled')).toBe(true);
    expect(validateQueueTransition('admitted', 'canceled')).toBe(false);
    expect(validateQueueTransition('canceled', 'admitted')).toBe(false);
  });
});
