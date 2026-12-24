/**
 * T10：服务端当前轮有界 live 投影（重连快照/幂等/容量/输出上限）。
 */
import { describe, expect, test } from 'bun:test';
import {
  ServerLiveTurnProjection,
  LIVE_TURN_STATUS,
  LIVE_ITEM_RETENTION,
} from '@modules/session/kernel/SessionLiveProjection';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  sessionId = 's-live'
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

describe('服务端 live turn 投影（T10）', () => {
  test('当前轮聚合文本/工具结果并截断超长输出；重复/乱序事件幂等；turn/end 清空', () => {
    const projection = new ServerLiveTurnProjection({
      maxToolOutputChars: 10,
      maxItems: 10,
    });
    expect(projection.snapshot()).toBeNull();
    projection.observeEvent(ev(1, 'turn/start', { turn: 1 }));
    projection.observeEvent(
      ev(2, 'user/message', { messageId: 'u1', content: 'hi' })
    );
    projection.observeEvent(
      ev(3, 'assistant/text-batch', { messageId: 'a1', content: 'hel' })
    );
    projection.observeEvent(
      ev(4, 'assistant/text', { messageId: 'a1', content: 'lo' })
    );
    projection.observeEvent(
      ev(5, 'assistant/tool_call', {
        messageId: 'a1',
        toolCallId: 't1',
        name: 'read_file',
        arguments: '{}',
      })
    );
    projection.observeEvent(
      ev(6, 'tool/result', {
        toolCallId: 't1',
        result: '0123456789-extra-long-output',
        isError: false,
      })
    );
    const snap = projection.snapshot();
    expect(snap?.turnId).toBe(1);
    expect(snap?.status).toBe(LIVE_TURN_STATUS.running);
    const a1 = snap?.items.find((i) => i.id === 'a1');
    expect(a1?.content).toBe('hello');
    const tool = snap?.items.find((i) => i.toolCallId === 't1');
    expect(tool?.toolName).toBe('read_file');
    expect(tool?.completed).toBe(true);
    expect(tool?.result?.length).toBeLessThanOrEqual(10);

    // 重复与乱序事件不改变结果
    projection.observeEvent(
      ev(4, 'assistant/text', { messageId: 'a1', content: 'lo' })
    );
    projection.observeEvent(
      ev(3, 'assistant/text-batch', { messageId: 'a1', content: 'hel' })
    );
    const snap2 = projection.snapshot();
    expect(snap2?.items.find((i) => i.id === 'a1')?.content).toBe('hello');

    projection.observeEvent(
      ev(7, 'turn/end', { turn: 1, finishReason: 'stop' })
    );
    expect(projection.snapshot()).toBeNull();
  });

  test('文本上限、assistant/text replace 与 tool/canceled 终态语义', () => {
    const projection = new ServerLiveTurnProjection({
      maxTextChars: 5,
      retention: LIVE_ITEM_RETENTION.inProgressOnly,
    });
    projection.observeEvent(ev(1, 'turn/start', { turn: 1 }));
    projection.observeEvent(
      ev(2, 'assistant/text', { messageId: 'a1', content: 'hello' })
    );
    projection.observeEvent(
      ev(3, 'assistant/text', { messageId: 'a1', content: 'world' })
    );
    const snap1 = projection.snapshot();
    expect(
      snap1?.items.find((i) => i.id === 'a1')?.content.length
    ).toBeLessThanOrEqual(5);
    projection.observeEvent(
      ev(4, 'assistant/text', {
        messageId: 'a1',
        content: 'new',
        replace: true,
      })
    );
    expect(
      projection.snapshot()?.items.find((i) => i.id === 'a1')?.content
    ).toBe('new');
    projection.observeEvent(
      ev(5, 'assistant/tool_call', {
        messageId: 'a1',
        toolCallId: 't1',
        name: 'x',
      })
    );
    projection.observeEvent(ev(6, 'tool/canceled', { toolCallId: 't1' }));
    expect(
      projection.snapshot()?.items.some((i) => i.toolCallId === 't1')
    ).toBe(false);
  });

  test('inProgressItemsOnly 只保留进行中项；maxItems 有界；新 turn 替换旧状态', () => {
    const projection = new ServerLiveTurnProjection({
      retention: LIVE_ITEM_RETENTION.inProgressOnly,
      maxItems: 2,
    });
    projection.observeEvent(ev(1, 'turn/start', { turn: 1 }));
    projection.observeEvent(
      ev(2, 'user/message', { messageId: 'u1', content: 'x' })
    );
    projection.observeEvent(
      ev(3, 'assistant/tool_call', {
        messageId: 'a1',
        toolCallId: 't1',
        name: 'x',
      })
    );
    projection.observeEvent(
      ev(4, 'tool/result', { toolCallId: 't1', result: 'ok', isError: false })
    );
    projection.observeEvent(
      ev(5, 'assistant/tool_call', {
        messageId: 'a1',
        toolCallId: 't2',
        name: 'y',
      })
    );
    const snap = projection.snapshot();
    expect(snap).not.toBeNull();
    expect(snap?.items.length).toBeLessThanOrEqual(2);
    expect(snap?.items.every((i) => i.completed === false)).toBe(true);
    expect(snap?.items.some((i) => i.toolCallId === 't2')).toBe(true);

    projection.observeEvent(ev(6, 'turn/start', { turn: 2 }));
    expect(projection.snapshot()?.turnId).toBe(2);
    expect(projection.snapshot()?.items).toEqual([]);
  });
});
