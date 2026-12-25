import { describe, expect, it } from 'bun:test';
import {
  paginateGlobalEventHits,
  rankGlobalEventHits,
  type GlobalSessionEventHit,
} from '../../../packages/service/src/session/kernel/SessionGlobalEventSearch';

function hit(
  sessionId: string,
  seq: number,
  score: number,
  time = seq
): GlobalSessionEventHit {
  return {
    sessionId,
    seq,
    type: 'assistant/text',
    time,
    snippet: `hit-${sessionId}-${seq}`,
    score,
  };
}

describe('跨会话结构化事件搜索纯逻辑', () => {
  it('按 score desc → time desc → sessionId → seq 排序', () => {
    const ranked = rankGlobalEventHits([
      hit('s-b', 1, 2, 10),
      hit('s-a', 2, 2, 10),
      hit('s-a', 1, 2, 10),
      hit('s-c', 1, 5, 1),
    ]);
    expect(ranked.map((h) => `${h.sessionId}:${h.seq}`)).toEqual([
      's-c:1',
      's-a:1',
      's-a:2',
      's-b:1',
    ]);
  });

  it('cursor 分页不重复不遗漏，越界/非法 cursor 安全处理', () => {
    const hits = rankGlobalEventHits([
      hit('s-a', 1, 3, 1),
      hit('s-a', 2, 2, 2),
      hit('s-b', 1, 1, 3),
    ]);
    const page1 = paginateGlobalEventHits(hits, 2);
    expect(page1.hits.map((h) => h.seq)).toEqual([1, 2]);
    expect(page1.total).toBe(3);
    expect(page1.nextCursor).toBeDefined();
    const page2 = paginateGlobalEventHits(hits, 2, page1.nextCursor);
    expect(page2.hits.map((h) => h.seq)).toEqual([1]);
    expect(page2.nextCursor).toBeUndefined();
    expect(paginateGlobalEventHits(hits, 2, 'bad-cursor').hits.length).toBe(2);
    expect(
      paginateGlobalEventHits(hits, 2, 'bad-cursor').total
    ).toBe(3);
  });
});
