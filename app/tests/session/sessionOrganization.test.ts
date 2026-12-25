import { describe, expect, it } from 'bun:test';
import {
  advanceReadState,
  buildLineage,
  filterArchived,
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
});
