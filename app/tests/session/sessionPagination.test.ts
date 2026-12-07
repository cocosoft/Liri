/**
 * 会话列表分页切片（2026-12-07 P2-4）。
 */
import { describe, expect, it } from 'bun:test';

import { paginateSessions } from '../../src/infrastructure/http/handlers/sessionPagination';

describe('paginateSessions', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}` }));

  it('按 offset/limit 切片并返回总数', () => {
    const page = paginateSessions(items, 5, 0);
    expect(page.items.map((s) => s.id)).toEqual(['s0', 's1', 's2', 's3', 's4']);
    expect(page.total).toBe(12);
    expect(page.limit).toBe(5);
    expect(page.offset).toBe(0);

    const second = paginateSessions(items, 5, 5);
    expect(second.items.map((s) => s.id)).toEqual([
      's5',
      's6',
      's7',
      's8',
      's9',
    ]);
  });

  it('非法/越界参数收敛，不抛错', () => {
    const page = paginateSessions(items, Number.NaN, -5);
    expect(page.limit).toBe(100);
    expect(page.offset).toBe(0);
    expect(page.items).toHaveLength(12);

    const capped = paginateSessions(items, 9999, 0);
    expect(capped.limit).toBe(500);

    const beyond = paginateSessions(items, 5, 99);
    expect(beyond.items).toEqual([]);
    expect(beyond.total).toBe(12);
  });
});
