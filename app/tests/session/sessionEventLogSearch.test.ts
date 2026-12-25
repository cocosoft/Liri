import { describe, expect, it } from 'bun:test';
import { SessionEventLogSearchIndex } from '../../../packages/service/src/session/kernel/SessionEventLogSearchIndex';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(seq: number, type: string, data: unknown): LiriEvent {
  return { type, seq, time: seq, sessionId: 's', data } as LiriEvent;
}

describe('全日志结构化事件搜索', () => {
  it('检索消息/工具调用/工具结果并支持类型过滤与稳定 cursor', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', {
        content: '请读取 package.json',
        messageId: 'm-1',
      }),
      ev(2, 'assistant/tool_call', {
        toolCallId: 't1',
        name: 'read_file',
        args: { path: 'package.json' },
      }),
      ev(3, 'tool/result', {
        callSeq: 2,
        toolCallId: 't1',
        result: 'package.json 内容',
      }),
      ev(4, 'context/steering', { message: 'package.json 注入内容' }),
    ];
    const index = new SessionEventLogSearchIndex(events);
    const all = index.searchEvents('package.json', { limit: 2 });
    expect(all.hits.map((h) => h.seq)).toEqual([1, 2]);
    expect(all.hits[0].messageId).toBe('m-1');
    expect(all.total).toBe(3);
    expect(all.nextCursor).toBeDefined();
    const page2 = index.searchEvents('package.json', {
      limit: 2,
      cursor: all.nextCursor,
    });
    expect(page2.hits.map((h) => h.seq)).toEqual([3]);
    expect(page2.nextCursor).toBeUndefined();
    const toolOnly = index.searchEvents('package.json', { kinds: ['tool'] });
    expect(toolOnly.hits.map((h) => h.seq)).toEqual([2, 3]);
    expect(all.hits[1].toolName).toBe('read_file');

    // 持久化快照 roundtrip + 非法快照拒绝
    const restored = SessionEventLogSearchIndex.fromSnapshot(
      index.toSnapshot()
    );
    expect(restored).not.toBeNull();
    expect(
      restored!.searchEvents('package.json').hits.map((h) => h.seq)
    ).toEqual([1, 2, 3]);
    expect(SessionEventLogSearchIndex.fromSnapshot({ version: 2 })).toBeNull();
  });
});
