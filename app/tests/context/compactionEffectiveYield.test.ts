/**
 * Issue #2814：有效压缩判据（低收益/0% 不清退避）与 snip noop。
 */
import { describe, expect, it } from 'bun:test';
import {
  isEffectiveCompactionReduction,
  MIN_EFFECTIVE_COMPACTION_SAVING_RATIO,
} from '@openliri/context-engine/compaction/compactionOutcome';
import { snipMessages } from '@openliri/context-engine/compaction/SnipEngine';

describe('有效压缩判据（#2814）', () => {
  it('0% / 0.04% / 0.10% 不算有效，>=1% 且不超预算才算有效', () => {
    expect(MIN_EFFECTIVE_COMPACTION_SAVING_RATIO).toBe(0.01);
    expect(isEffectiveCompactionReduction(57062, 57062)).toBe(false);
    expect(isEffectiveCompactionReduction(50000, 49980)).toBe(false);
    expect(isEffectiveCompactionReduction(49747, 49697)).toBe(false);
    expect(
      isEffectiveCompactionReduction(50000, 49500, { maxTokens: 45000 })
    ).toBe(false);
    expect(
      isEffectiveCompactionReduction(50000, 49000, { maxTokens: 49500 })
    ).toBe(true);
  });

  it('无可裁剪轮次时 snip 返回 applied:false（noop）', () => {
    const out = snipMessages([
      { role: 'user', content: 'u1' },
      { role: 'assistant', content: 'a1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a2' },
    ] as never);
    expect(out.applied).toBe(false);
    expect(out.turnsSnipped).toBe(0);
  });
});
