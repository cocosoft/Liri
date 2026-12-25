import { describe, expect, it } from 'bun:test';
import {
  computeGlobalSearchFingerprint,
  filterGlobalSearchSessions,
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
    surface: 'current',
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

  it('默认排除归档会话，includeArchived=true 时纳入；moduleType 过滤生效', () => {
    const sessions = [
      { id: 's-active', title: 'A', metadata: { moduleType: 'chat' } },
      {
        id: 's-archived',
        title: 'B',
        metadata: { moduleType: 'chat', archivedAt: '2026-12-01T00:00:00Z' },
      },
      { id: 's-office', title: 'C', metadata: { moduleType: 'office' } },
    ];
    const active = filterGlobalSearchSessions(sessions, {});
    expect(active.sessions.map((s) => s.id)).toEqual(['s-active', 's-office']);
    expect(active.archivedFiltered).toBe(1);
    const withArchived = filterGlobalSearchSessions(sessions, {
      includeArchived: true,
      moduleType: 'chat',
    });
    expect(withArchived.sessions.map((s) => s.id)).toEqual([
      's-active',
      's-archived',
    ]);
    expect(withArchived.archivedFiltered).toBe(0);
    expect(withArchived.moduleFiltered).toBe(1);
  });

  it('cursor 绑定语料 revision：revision 变化时重置首页并标记 staleCursor', () => {
    const hits = rankGlobalEventHits([
      hit('s-a', 1, 3, 1),
      hit('s-a', 2, 2, 2),
      hit('s-b', 1, 1, 3),
    ]);
    const fp1 = computeGlobalSearchFingerprint(['s-a:2:2:2', 's-b:2:1:1']);
    const fp2 = computeGlobalSearchFingerprint(['s-a:2:3:3', 's-b:2:1:1']);
    expect(fp1).not.toBe(fp2);
    const page1 = paginateGlobalEventHits(hits, 2, undefined, fp1);
    expect(page1.nextCursor).toBeDefined();
    const same = paginateGlobalEventHits(hits, 2, page1.nextCursor, fp1);
    expect(same.hits.map((h) => h.seq)).toEqual([1]);
    expect(same.staleCursor).toBeUndefined();
    const stale = paginateGlobalEventHits(hits, 2, page1.nextCursor, fp2);
    expect(stale.staleCursor).toBe(true);
    expect(stale.hits.map((h) => h.seq)).toEqual([1, 2]);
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
    expect(paginateGlobalEventHits(hits, 2, 'bad-cursor').total).toBe(3);
  });
});
