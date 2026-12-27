/**
 * GitHub #751：超长会话摘要截断正文时保留来源行。
 */
import { describe, expect, it } from 'bun:test';
import { buildSessionSummaryMemoryInput } from '@openliri/infra/memory/adapters/SessionSummaryAdapter';

describe('会话摘要截断保留来源行（#751）', () => {
  it('5000 字正文截断后总长 ≤2000 且来源行完整保留', () => {
    const built = buildSessionSummaryMemoryInput({
      sessionId: 'sess-long-provenance',
      content: 'x'.repeat(5000),
      keywords: [],
      compactedRange: { startSeq: 1, endSeq: 10 },
      summarySeq: 20,
    });
    expect(built).not.toBeNull();
    const content = built!.content;
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content.length).toBeGreaterThan(20);
    expect(content.startsWith('【会话 sess-lon 阶段摘要】')).toBe(true);
    expect(content).toContain(
      '[来源] 会话 sess-long-provenance · 事件区间 1-10 · 摘要事件 seq 20'
    );
  });
});
