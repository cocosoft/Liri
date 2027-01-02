import { describe, expect, test } from 'bun:test';
import { queryLiteSessions } from '@modules/session';

const rows = [
  { id: 'a', moduleType: 'chat', updatedAt: '2027-01-01T03:00:00Z' },
  {
    id: 'b',
    moduleType: 'project',
    projectId: 'proj_1_aa',
    updatedAt: '2027-01-01T04:00:00Z',
    section: 'pinned',
  },
  {
    id: 'c',
    workspaceId: 'proj_2_bb',
    updatedAt: '2027-01-01T05:00:00Z',
    archivedAt: '2027-01-01T06:00:00Z',
  },
  { id: 'd', updatedAt: '2027-01-01T02:00:00Z', section: 'other' },
];

describe('Phase P2 lite 会话页查询（作用域/归档/分区/分页下推）', () => {
  test('缺省按 updatedAt desc, id asc 排序并分页', () => {
    const page = queryLiteSessions(rows, { limit: 2, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.limit).toBe(2);
    expect(page.offset).toBe(1);
    expect(page.items.map((i) => i.id)).toEqual(['a', 'd']);
  });

  test('作用域/归档/分区过滤在查询层收口', () => {
    expect(
      queryLiteSessions(rows, { moduleType: 'project' }).items.map((i) => i.id)
    ).toEqual(['b']);
    expect(
      queryLiteSessions(rows, {
        projectId: 'proj_2_bb',
        includeArchived: true,
      }).items.map((i) => i.id)
    ).toEqual(['c']);
    expect(
      queryLiteSessions(rows, { section: 'pinned' }).items.map((i) => i.id)
    ).toEqual(['b']);
    expect(queryLiteSessions(rows, { includeArchived: false }).total).toBe(3);
  });

  test('limit 上限 500/非法回落 100', () => {
    expect(queryLiteSessions(rows, { limit: 9999 }).limit).toBe(500);
    expect(queryLiteSessions(rows, { limit: -1 }).limit).toBe(100);
    expect(queryLiteSessions(rows, { offset: -5 }).offset).toBe(0);
  });
});
