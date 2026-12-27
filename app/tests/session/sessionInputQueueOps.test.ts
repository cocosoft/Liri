import { describe, expect, it } from 'bun:test';
import {
  countQueuedSessionInputs,
  deriveSessionInputQueue,
  MAX_SESSION_INPUT_QUEUE_ITEMS,
  nextQueuedInput,
  planSessionInputEnqueue,
  planSessionInputReorder,
  planSessionInputStart,
  planSessionInputUpdate,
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

const baseEvents: LiriEvent[] = [
  ev(1, {
    message: 'first',
    source: 'user',
    inputId: 'i1',
    status: 'queued',
    createdAt: 10,
  }),
  ev(2, {
    message: 'second',
    source: 'user',
    inputId: 'i2',
    status: 'queued',
    createdAt: 20,
  }),
];

describe('输入队列编辑/重排/提前开始', () => {
  it('派生队列支持 update 文本与 order 排序，非法状态转换被忽略', () => {
    expect(validateQueueTransition('queued', 'queued', 'update')).toBe(true);
    expect(validateQueueTransition('queued', 'queued')).toBe(false);
    const updated = [
      ...baseEvents,
      ev(3, {
        message: 'first-edited',
        source: 'user',
        inputId: 'i1',
        status: 'queued',
        operation: 'update',
        createdAt: 10,
      }),
      ev(4, {
        message: 'second',
        source: 'user',
        inputId: 'i2',
        status: 'queued',
        operation: 'reorder',
        createdAt: 20,
        order: 0,
      }),
      ev(5, {
        message: 'first-edited',
        source: 'user',
        inputId: 'i1',
        status: 'queued',
        operation: 'reorder',
        createdAt: 10,
        order: 1,
      }),
    ];
    const queue = deriveSessionInputQueue(updated);
    expect(queue.map((i) => [i.inputId, i.text, i.order])).toEqual([
      ['i2', 'second', 0],
      ['i1', 'first-edited', 1],
    ]);
    expect(nextQueuedInput(updated)?.inputId).toBe('i2');
  });

  it('工作目录模型通知不进入用户输入队列', () => {
    const withNotice = [
      ...baseEvents,
      ev(3, {
        message: '[工作目录] 已切换为：/next',
        text: '[工作目录] 已切换为：/next',
        source: 'workspace',
        inputId: 'workspace_notice_1',
        status: 'queued',
        createdAt: 30,
      }),
    ];
    expect(deriveSessionInputQueue(withNotice).map((i) => i.inputId)).toEqual([
      'i1',
      'i2',
    ]);
    expect(nextQueuedInput(withNotice)?.inputId).toBe('i1');
  });

  it('待消费输入上限 100：满队列返回 queue_full，忽略 workspace 通知', () => {
    expect(MAX_SESSION_INPUT_QUEUE_ITEMS).toBe(100);
    const queued = Array.from({ length: 100 }, (_, i) =>
      ev(i + 1, {
        message: `m${i}`,
        source: 'user',
        inputId: `in_${i}`,
        status: 'queued',
        createdAt: i,
      })
    );
    expect(countQueuedSessionInputs(queued)).toBe(100);
    expect(planSessionInputEnqueue(queued)).toEqual({
      ok: false,
      reason: 'queue_full',
      queued: 100,
      limit: 100,
    });
    const withNotice = [
      ...queued.slice(0, 2),
      ev(99, {
        message: 'notice',
        source: 'workspace',
        inputId: 'workspace_notice_x',
        status: 'queued',
        createdAt: 99,
      }),
    ];
    expect(countQueuedSessionInputs(withNotice)).toBe(2);
    expect(planSessionInputEnqueue(withNotice, 3)).toMatchObject({ ok: true });
    expect(planSessionInputEnqueue(queued.slice(0, 2), 2)).toMatchObject({
      ok: false,
      reason: 'queue_full',
      queued: 2,
      limit: 2,
    });
  });

  it('上限只统计 queued：历史 admitted/canceled 记录不占队列容量', () => {
    // 120 条历史输入：50 条 queued→admitted、50 条 queued→canceled、20 条终态
    const history: ReturnType<typeof ev>[] = [];
    let seq = 1;
    for (let i = 0; i < 50; i++) {
      history.push(
        ev(seq++, {
          message: `ad_${i}`,
          source: 'user',
          inputId: `ad_${i}`,
          status: 'queued',
          createdAt: i,
        }),
        ev(seq++, {
          message: `ad_${i}`,
          source: 'user',
          inputId: `ad_${i}`,
          status: 'admitted',
          createdAt: i,
        })
      );
    }
    for (let i = 0; i < 70; i++) {
      history.push(
        ev(seq++, {
          message: `ca_${i}`,
          source: 'user',
          inputId: `ca_${i}`,
          status: 'queued',
          createdAt: 100 + i,
        }),
        ev(seq++, {
          message: `ca_${i}`,
          source: 'user',
          inputId: `ca_${i}`,
          status: 'canceled',
          createdAt: 100 + i,
        })
      );
    }
    expect(countQueuedSessionInputs(history)).toBe(0);
    expect(planSessionInputEnqueue(history)).toEqual({
      ok: true,
      queued: 0,
      limit: 100,
    });

    const onePending = [
      ...history,
      ev(seq++, {
        message: 'pending',
        source: 'user',
        inputId: 'pending',
        status: 'queued',
        createdAt: 999,
      }),
    ];
    expect(countQueuedSessionInputs(onePending)).toBe(1);
    expect(planSessionInputEnqueue(onePending, 2)).toEqual({
      ok: true,
      queued: 1,
      limit: 2,
    });
  });

  it('readSessionQueueEvents 按 context/steering 分页读取，避免长会话 10000 事件窗口截断', async () => {
    const { readSessionQueueEvents } = await import(
      '@modules/session/kernel/SessionInputQueue'
    );
    const queries: Array<Record<string, unknown>> = [];
    const pages = [
      {
        events: [
          ev(1, {
            message: 'older',
            source: 'user',
            inputId: 'i1',
            status: 'queued',
            createdAt: 1,
          }),
          ev(2, {
            message: 'older2',
            source: 'user',
            inputId: 'i2',
            status: 'queued',
            createdAt: 2,
          }),
        ],
        tailSeq: 5,
        hasMore: true,
        hasEarlier: false,
      },
      {
        events: [
          ev(5, {
            message: 'latest',
            source: 'user',
            inputId: 'i3',
            status: 'queued',
            createdAt: 5,
          }),
        ],
        tailSeq: 5,
        hasMore: false,
        hasEarlier: true,
      },
    ];
    let index = 0;
    const reader = {
      getSessionEvents: async (
        _sessionId: string,
        query?: Record<string, unknown>
      ) => {
        queries.push(query ?? {});
        return pages[index++] ?? { events: [], tailSeq: 5, hasMore: false };
      },
    };
    const events = await readSessionQueueEvents(reader, 's1');
    expect(queries).toEqual([
      { fromSeq: 1, types: ['context/steering'], limit: 10000 },
      { fromSeq: 3, types: ['context/steering'], limit: 10000 },
    ]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 5]);
  });

  it('planUpdate/planReorder/planStart 校验并给出明确失败原因', () => {
    const update = planSessionInputUpdate(baseEvents, 'i1', ' edited ');
    expect(update).toMatchObject({
      ok: true,
      data: { message: 'edited', text: 'edited', operation: 'update' },
    });
    expect(planSessionInputUpdate(baseEvents, 'missing', 'x')).toEqual({
      ok: false,
      reason: 'not_found',
    });
    expect(
      planSessionInputUpdate(
        [
          ...baseEvents,
          ev(3, {
            inputId: 'i1',
            status: 'canceled',
            message: 'first',
            source: 'user',
          }),
        ],
        'i1',
        'x'
      )
    ).toEqual({ ok: false, reason: 'not_queued' });

    expect(planSessionInputReorder(baseEvents, ['i2', 'i1'])).toEqual({
      ok: true,
      items: expect.any(Array),
      updates: [
        { inputId: 'i2', order: 0 },
        { inputId: 'i1', order: 1 },
      ],
    });
    expect(planSessionInputReorder(baseEvents, ['i2'])).toMatchObject({
      ok: false,
      reason: 'invalid_order',
    });
    expect(planSessionInputReorder(baseEvents, ['i2', 'i2'])).toEqual({
      ok: false,
      reason: 'invalid_order',
    });

    expect(planSessionInputStart(baseEvents, 'i2')).toMatchObject({
      ok: true,
      item: { inputId: 'i2' },
      queued: [{ inputId: 'i1' }],
    });
    expect(planSessionInputStart(baseEvents, 'missing')).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });
});
