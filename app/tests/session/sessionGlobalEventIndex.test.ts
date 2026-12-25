import { describe, expect, it } from 'bun:test';
import { SessionGlobalEventIndex } from '../../../packages/service/src/session/kernel/SessionGlobalEventIndex';
import type { LiriEvent } from '../../../packages/service/src/session/types/events';

function ev(
  sessionId: string,
  seq: number,
  type: string,
  data: unknown,
  time = seq
): LiriEvent {
  return { type, seq, time, sessionId, data } as LiriEvent;
}

const sessionA: LiriEvent[] = [
  ev('s-a', 1, 'user/message', {
    content: '请读取 package.json',
    messageId: 'a-1',
  }),
  ev('s-a', 2, 'assistant/tool_call', {
    toolCallId: 't1',
    name: 'read_file',
    args: { path: 'package.json' },
  }),
];
const sessionB: LiriEvent[] = [
  ev('s-b', 1, 'user/message', {
    content: '另一个 package.json 查询',
    messageId: 'b-1',
  }),
];

describe('SessionGlobalEventIndex 全局事件索引', () => {
  it('upsert/search 过滤/排序/归档/删除与替换', () => {
    const index = new SessionGlobalEventIndex();
    index.upsertSession({
      sessionId: 's-a',
      title: 'A 会话',
      generation: 2,
      events: sessionA,
    });
    index.upsertSession({
      sessionId: 's-b',
      title: 'B 归档',
      archived: true,
      generation: 2,
      events: sessionB,
    });
    expect(index.size).toBe(2);
    expect(index.hasSession('s-a')).toBe(true);

    const active = index.search('package.json');
    expect(active.hits.map((h) => h.sessionId)).toEqual(['s-a', 's-a']);
    expect(active.hits[0].sessionTitle).toBe('A 会话');
    expect(active.perSessionTruncated).toBe(false);

    const withArchived = index.search('package.json', {
      includeArchived: true,
    });
    expect(new Set(withArchived.hits.map((h) => h.sessionId))).toEqual(
      new Set(['s-a', 's-b'])
    );
    const toolOnly = index.search('package.json', { kinds: ['tool'] });
    expect(toolOnly.hits.map((h) => h.type)).toEqual(['assistant/tool_call']);
    expect(active.hits.every((h) => h.surface === 'current')).toBe(true);
    expect(
      index.search('package.json', { surfaces: ['shadowed'] }).hits
    ).toEqual([]);

    // upsert 相同 identity 不重复/不破坏
    index.upsertSession({
      sessionId: 's-a',
      title: 'A 会话',
      generation: 2,
      events: sessionA,
    });
    expect(index.search('package.json').hits.length).toBe(2);

    // 替换：旧命中消失
    index.upsertSession({
      sessionId: 's-a',
      generation: 2,
      events: [
        ev('s-a', 1, 'user/message', { content: '无关键词', messageId: 'a-2' }),
      ],
    });
    expect(index.search('package.json').hits.length).toBe(0);

    index.removeSession('s-b');
    expect(index.size).toBe(1);
    expect(
      index.search('package.json', { includeArchived: true }).hits
    ).toEqual([]);
  });

  it('快照 roundtrip 保留检索结果，非法/旧版本快照拒绝', () => {
    const index = new SessionGlobalEventIndex();
    index.upsertSession({
      sessionId: 's-a',
      title: 'A',
      generation: 3,
      events: sessionA,
    });
    const snapshot = index.toSnapshot();
    expect(snapshot.version).toBe(1);
    const before = index.search('package.json').hits.map((h) => h.seq);
    const restored = SessionGlobalEventIndex.fromSnapshot(snapshot);
    expect(restored).not.toBeNull();
    expect(restored!.search('package.json').hits.map((h) => h.seq)).toEqual(
      before
    );
    expect(
      restored!
        .search('package.json')
        .hits.every((h) => h.surface === 'current')
    ).toBe(true);
    expect(SessionGlobalEventIndex.fromSnapshot({ version: 2 })).toBeNull();
    expect(
      SessionGlobalEventIndex.fromSnapshot({ version: 1, sessions: [] })
    ).not.toBeNull();
    expect(
      SessionGlobalEventIndex.fromSnapshot({ version: 1, sessions: 'bad' })
    ).toBeNull();
  });
});
