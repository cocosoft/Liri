import { describe, expect, test } from 'bun:test';
import { queryLiteSessions, querySessions } from '@modules/session';

const liteRows = [
  { id: 'chat-a', moduleType: 'chat', updatedAt: '2027-01-01T03:00:00Z' },
  {
    id: 'proj-b',
    moduleType: 'project',
    projectId: 'proj_1_aa',
    section: 'pinned',
    updatedAt: '2027-01-01T04:00:00Z',
  },
  {
    id: 'legacy-c',
    workspaceId: 'proj_2_bb',
    updatedAt: '2027-01-01T05:00:00Z',
    archivedAt: '2027-01-01T06:00:00Z',
  },
  { id: 'chat-d', updatedAt: '2027-01-01T02:00:00Z', section: 'other' },
];

const fullRows = liteRows.map((row) => {
  const updatedAt = Date.parse(row.updatedAt);
  const { updatedAt: _updatedAt, ...rest } = row;
  return {
    ...rest,
    createdAt: 1,
    updatedAt,
    lastActivityAt: updatedAt,
    status: 'idle',
    type: 'chat',
    metadata: {
      ...(row.moduleType ? { moduleType: row.moduleType } : {}),
      ...(row.projectId ? { projectId: row.projectId } : {}),
      ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
      ...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
      ...(row.section ? { section: row.section } : {}),
    },
  };
}) as never;

describe('Phase P2 lite/full 列表下推语义一致性', () => {
  test('同作用域/归档/分区/分页在 lite 与 full 查询得到相同 id 顺序', () => {
    const cases = [
      {},
      { moduleType: 'project' },
      { moduleType: 'chat' },
      { projectId: 'proj_2_bb' },
      { includeArchived: true },
      { section: 'pinned' },
      { limit: 2, offset: 1 },
      { includeArchived: true, limit: 2, offset: 0 },
    ] as const;
    for (const query of cases) {
      const lite = queryLiteSessions(liteRows, query);
      const full = querySessions(fullRows, query);
      expect(full.items.map((i) => i.id)).toEqual(
        lite.items.map((i) => i.id)
      );
      expect(full.total).toBe(lite.total);
      expect(full.limit).toBe(lite.limit);
      expect(full.offset).toBe(lite.offset);
    }
  });
});
