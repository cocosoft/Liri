import { describe, expect, test } from 'bun:test';
import { querySessions } from '@modules/session';

const rows = [
  { id: 'a', createdAt: 1, updatedAt: 300, metadata: { moduleType: 'chat' } },
  {
    id: 'b',
    createdAt: 1,
    updatedAt: 400,
    metadata: {
      moduleType: 'project',
      projectId: 'proj_1_aa',
      section: 'pinned',
    },
  },
  {
    id: 'c',
    createdAt: 1,
    updatedAt: 500,
    metadata: { workspaceId: 'proj_2_bb', archivedAt: '2027-01-01' },
  },
  { id: 'd', createdAt: 1, updatedAt: 200, metadata: { section: 'other' } },
] as never;

describe('Phase P2 完整会话列表页查询', () => {
  test('作用域/归档/分区/排序/分页在数据源层收口', () => {
    const page = querySessions(rows, { limit: 2, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.items.map((i) => i.id)).toEqual(['a', 'd']);
    expect(
      querySessions(rows, { moduleType: 'project' }).items.map((i) => i.id)
    ).toEqual(['b']);
    expect(
      querySessions(rows, {
        projectId: 'proj_2_bb',
        includeArchived: true,
      }).items.map((i) => i.id)
    ).toEqual(['c']);
    expect(
      querySessions(rows, { section: 'pinned' }).items.map((i) => i.id)
    ).toEqual(['b']);
  });
});
