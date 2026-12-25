import { describe, expect, it } from 'bun:test';
import {
  SessionEventLogSearchIndex,
  classifyEventSearchSurfaces,
} from '../../../packages/service/src/session/kernel/SessionEventLogSearchIndex';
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
    expect(SessionEventLogSearchIndex.fromSnapshot({ version: 3 })).toBeNull();
  });

  it('surface 三态：压缩区间覆盖=shadowed、普通=current、log-only 显式可检；快照 v2 往返与 v1 降级', () => {
    const events: LiriEvent[] = [
      ev(1, 'user/message', { content: 'alpha 旧消息', messageId: 'm-1' }),
      ev(2, 'assistant/text', { content: 'alpha 回复', messageId: 'm-2' }),
      ev(3, 'context/compaction', {
        phase: 'done',
        compactedRange: { startSeq: 1, endSeq: 2 },
        summary: 'alpha 已压缩',
      }),
      ev(4, 'user/message', { content: 'alpha 新消息', messageId: 'm-3' }),
      ev(5, 'system/error', {
        module: 'test',
        action: 'probe',
        error: 'alpha swallowed failure',
      }),
    ];
    const surfaces = classifyEventSearchSurfaces(events);
    expect(surfaces.get(1)).toBe('shadowed');
    expect(surfaces.get(2)).toBe('shadowed');
    expect(surfaces.get(3)).toBe('current');
    expect(surfaces.get(4)).toBe('current');
    expect(surfaces.get(5)).toBe('log-only');

    const index = new SessionEventLogSearchIndex(events);
    const defaults = index.searchEvents('alpha');
    expect(defaults.hits.map((h) => [h.seq, h.surface])).toEqual([
      [1, 'shadowed'],
      [2, 'shadowed'],
      [4, 'current'],
    ]);
    const shadowed = index.searchEvents('alpha', { surfaces: ['shadowed'] });
    expect(shadowed.hits.map((h) => h.seq)).toEqual([1, 2]);
    const logOnly = index.searchEvents('alpha', { surfaces: ['log-only'] });
    expect(logOnly.hits.map((h) => [h.seq, h.surface])).toEqual([
      [5, 'log-only'],
    ]);
    expect(
      index
        .searchEvents('alpha', { surfaces: ['current', 'log-only'] })
        .hits.map((h) => h.seq)
    ).toEqual([4, 5]);

    const snapshot = index.toSnapshot();
    expect(snapshot.version).toBe(2);
    const restored = SessionEventLogSearchIndex.fromSnapshot(snapshot);
    expect(restored).not.toBeNull();
    expect(
      restored!
        .searchEvents('alpha', {
          surfaces: ['current', 'shadowed', 'log-only'],
        })
        .hits.map((h) => [h.seq, h.surface])
    ).toEqual([
      [1, 'shadowed'],
      [2, 'shadowed'],
      [4, 'current'],
      [5, 'log-only'],
    ]);

    // v1 旧快照缺 surface 字段：按事件类型降级（消息=current，log-only 无法恢复为 log-only 时仍可读不崩）
    const v1 = {
      version: 1 as const,
      eventRevision: snapshot.eventRevision,
      documents: snapshot.documents.map(({ surface: _s, ...rest }) => rest),
    };
    const legacy = SessionEventLogSearchIndex.fromSnapshot(v1);
    expect(legacy).not.toBeNull();
    expect(legacy!.searchEvents('alpha').hits.length).toBeGreaterThan(0);
    expect(
      SessionEventLogSearchIndex.fromSnapshot({ version: 2, documents: [] })
    ).toBeNull();
  });
});
