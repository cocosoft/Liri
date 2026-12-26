import { describe, expect, it } from 'bun:test';
import { formatMemoryFreshnessTag } from '@openliri/infra/memory';

describe('长期记忆逐条新鲜度标记', () => {
  const now = Date.parse('2026-12-26T00:00:00.000Z');

  it('已确认记忆标注确认日期与更新时间/年龄', () => {
    const tag = formatMemoryFreshnessTag(
      {
        verifiedAt: new Date('2026-12-25T12:00:00.000Z'),
        updatedAt: new Date('2026-12-24T00:00:00.000Z'),
      },
      now
    );
    expect(tag).toBe('〔已确认 2026-12-25 · 更新 2026-12-24（2天前）〕');
  });

  it('未验证记忆明确标注未验证；无更新日期不造值；非法日期忽略', () => {
    expect(formatMemoryFreshnessTag({}, now)).toBe('〔未验证〕');
    expect(
      formatMemoryFreshnessTag(
        {
          verifiedAt: 'bad-date',
          updatedAt: new Date('2026-12-26T00:00:00.000Z'),
        },
        now
      )
    ).toBe('〔未验证 · 更新 2026-12-26〕');
  });
});
