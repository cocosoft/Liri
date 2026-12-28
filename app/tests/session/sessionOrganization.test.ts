import { describe, expect, it } from 'bun:test';
import {
  advanceReadState,
  buildLineage,
  computeSessionHasUnread,
  filterArchived,
  filterSessionsBySection,
  validateReadSeq,
} from '../../../packages/service/src/session/kernel/SessionOrganization';

describe('会话组织：读状态 / 归档 / 血缘', () => {
  it('读游标只允许 0..lastSeq 单调前进', () => {
    expect(validateReadSeq(0, 10)).toBe(true);
    expect(validateReadSeq(10, 10)).toBe(true);
    expect(validateReadSeq(11, 10)).toBe(false);
    expect(validateReadSeq(1.5, 10)).toBe(false);
    expect(advanceReadState(5, 3, 10).lastReadSeq).toBe(5);
    expect(advanceReadState(5, 8, 10).lastReadSeq).toBe(8);
    expect(advanceReadState(0, 10, 10).hasUnread).toBe(false);
    expect(advanceReadState(0, 5, 10).hasUnread).toBe(true);
  });

  it('归档过滤默认排除已归档，includeArchived 返回全部', () => {
    const sessions = [
      { id: 'a', archivedAt: '2026-12-25T00:00:00.000Z' },
      { id: 'b' },
    ];
    expect(filterArchived(sessions).map((s) => s.id)).toEqual(['b']);
    expect(filterArchived(sessions, true).map((s) => s.id)).toEqual(['a', 'b']);
  });

  it('按 section 过滤：all/空不过滤；顶层与 metadata 兼容', () => {
    const sessions = [
      { id: 'a', section: '工作' },
      { id: 'b', metadata: { section: '学习' } },
      { id: 'c', metadata: {} },
    ];
    expect(filterSessionsBySection(sessions).map((s) => s.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(filterSessionsBySection(sessions, 'all').map((s) => s.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
    expect(filterSessionsBySection(sessions, '工作').map((s) => s.id)).toEqual([
      'a',
    ]);
    expect(
      filterSessionsBySection(sessions, ' 学习 ').map((s) => s.id)
    ).toEqual(['b']);
  });

  it('按 parentSessionId 构建祖先/子会话血缘且隔离其他租户', () => {
    const sessions = [
      { id: 'root', title: 'Root' },
      { id: 'child1', title: 'Child 1', metadata: { parentSessionId: 'root' } },
      { id: 'grand', title: 'Grand', metadata: { parentSessionId: 'child1' } },
      { id: 'other', title: 'Other' },
    ];
    const lineage = buildLineage(sessions, 'child1');
    expect(lineage.ancestors.map((s) => s.id)).toEqual(['root']);
    expect(lineage.children.map((s) => s.id)).toEqual(['grand']);
    expect(buildLineage(sessions, 'missing')).toEqual({
      sessionId: 'missing',
      ancestors: [],
      children: [],
    });
  });

  it('Issue #1718 单条会话 hasUnread 投影：lastReadAt 与 updatedAt(number/string) 比较', () => {
    expect(
      computeSessionHasUnread({
        updatedAt: 200,
        metadata: { lastReadAt: 100 },
      })
    ).toBe(true);
    expect(
      computeSessionHasUnread({
        updatedAt: '2026-12-28T00:00:00.000Z',
        metadata: { lastReadAt: Date.parse('2026-12-27T00:00:00.000Z') },
      })
    ).toBe(true);
    expect(
      computeSessionHasUnread({
        updatedAt: 100,
        metadata: { lastReadAt: 100 },
      })
    ).toBe(false);
    expect(computeSessionHasUnread({ updatedAt: 200, metadata: {} })).toBe(
      false
    );
    expect(computeSessionHasUnread({ updatedAt: 200, lastReadAt: 100 })).toBe(
      true
    );
  });

  it('Issue #1586 血缘子节点携带 sideChat/status/updatedAt/archivedAt 活动字段', () => {
    const sessions = [
      { id: 'root', title: 'Root', status: 'active', updatedAt: 100 },
      {
        id: 'side-1',
        title: '侧边对话',
        status: 'running',
        updatedAt: '2026-12-28T01:02:03.000Z',
        metadata: {
          parentSessionId: 'root',
          sideChat: true,
          archivedAt: '2026-12-28T02:00:00.000Z',
        },
      },
    ];
    const lineage = buildLineage(sessions, 'root');
    expect(lineage.children).toEqual([
      {
        id: 'side-1',
        title: '侧边对话',
        status: 'running',
        updatedAt: '2026-12-28T01:02:03.000Z',
        sideChat: true,
        archivedAt: '2026-12-28T02:00:00.000Z',
      },
    ]);
  });
});
