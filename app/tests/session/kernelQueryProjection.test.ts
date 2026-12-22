/**
 * 阶段 P2：从事件重建的列表摘要与消息搜索投影测试。
 */
import { describe, expect, test } from 'bun:test';
import {
  projectSessionSummary,
  searchProjectedMessages,
} from '@modules/session/kernel/SessionQueryProjection';
import type { LiriEvent } from '@modules/session/types/events';

function ev(
  seq: number,
  type: LiriEvent['type'],
  data: Record<string, unknown>,
  extra: { time?: number; sessionId?: string } = {}
): LiriEvent {
  return {
    type,
    seq,
    time: extra.time ?? 1700000000000 + seq,
    sessionId: extra.sessionId ?? 's-q',
    schemaVersion: 1,
    data,
  } as LiriEvent;
}

describe('事件重建会话摘要/搜索投影（P2）', () => {
  const events: LiriEvent[] = [
    ev(1, 'turn/start', { turn: 1 }),
    ev(2, 'user/message', {
      content: 'Alpha needle question',
      messageId: 'u1',
    }),
    ev(3, 'assistant/thinking', {
      content: 'thinking needle',
      messageId: 'a1',
    }),
    ev(4, 'assistant/text', { content: 'Beta needle answer', messageId: 'a1' }),
    ev(5, 'session/title', { title: 'First Title', source: 'preliminary' }),
    ev(6, 'session/title', { title: 'Final Title', source: 'final' }),
    ev(7, 'session/workspace_changed', {
      workspacePath: '/tmp/ws',
      source: 'session',
      effectiveCwd: '/tmp/ws',
    }),
    ev(8, 'context/steering', { text: 'needle steering', source: 'user' }),
    ev(9, 'turn/end', { turn: 1, finishReason: 'stop' }),
  ];

  test('摘要从事件重建：计数/标题/工作目录/状态/尾部', () => {
    const summary = projectSessionSummary(events);
    expect(summary).toMatchObject({
      sessionId: 's-q',
      lastSeq: 9,
      lastActivityAt: 1700000000009,
      messageCount: 2,
      roundCount: 1,
      title: 'Final Title',
      workspacePath: '/tmp/ws',
      openTurnId: null,
      suspendedTurnId: null,
      sessionStatus: 'idle',
    });
  });

  test('未闭合/挂起状态来自回放', () => {
    const open = projectSessionSummary([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'x', messageId: 'u1' }),
    ]);
    expect(open.openTurnId).toBe(1);
    expect(open.sessionStatus).toBe('running');
    const suspended = projectSessionSummary([
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'session/suspension', {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
    ]);
    expect(suspended.suspendedTurnId).toBe(1);
    expect(suspended.sessionStatus).toBe('requires_action');
  });

  test('计数口径与任务分区/工具消息一致（仅 user+assistant）', () => {
    const withTool = [
      ev(1, 'turn/start', { turn: 1 }),
      ev(2, 'user/message', { content: 'q', messageId: 'u1' }),
      ev(3, 'assistant/tool_call', {
        toolCallId: 'c1',
        name: 'bash',
        args: {},
        messageId: 'a1',
      }),
      ev(4, 'tool/result', {
        callSeq: 3,
        toolCallId: 'c1',
        result: 'ok',
        messageId: 't1',
      }),
      ev(5, 'turn/end', { turn: 1, finishReason: 'stop' }),
    ];
    const summary = projectSessionSummary(withTool);
    expect(summary.roundCount).toBe(1);
    expect(summary.messageCount).toBe(2);
  });

  test('搜索只命中派生消息面内容，不命中 log-only steering', () => {
    const hits = searchProjectedMessages(events, 'needle');
    expect(hits.map((h) => [h.id, h.role])).toEqual([
      ['u1', 'user'],
      ['a1', 'assistant'],
    ]);
    expect(searchProjectedMessages(events, 'steering')).toEqual([]);
    expect(
      searchProjectedMessages(events, 'NEEDLE', { limit: 1 })
    ).toHaveLength(1);
    expect(searchProjectedMessages(events, '   ')).toEqual([]);
  });
});
