/**
 * 2026-12-08（P1-2）：技能执行结果读数回归。
 *
 * 守护：成功/失败分别计数；成功率可由 useCount / (useCount + failureCount) 得出；
 * 耗时累计不丢失。
 */
import { describe, expect, it } from 'bun:test';

import { applySkillOutcome } from '@modules/skills/services/SkillUsageTracker';
import type { SkillUsageStats } from '@modules/skills/services/SkillUsageTracker';

const base: SkillUsageStats = {
  skillName: 'office-verify',
  viewCount: 0,
  useCount: 0,
  firstUsedAt: 1,
};

describe('技能执行结果读数', () => {
  it('成功：useCount + 耗时', () => {
    const next = applySkillOutcome(base, {
      success: true,
      durationMs: 120,
      now: 1000,
    });
    expect(next.useCount).toBe(1);
    expect(next.lastUsedAt).toBe(1000);
    expect(next.failureCount).toBe(0);
    expect(next.lastDurationMs).toBe(120);
    expect(next.totalDurationMs).toBe(120);
  });

  it('失败：failureCount + 耗时，不计入 useCount', () => {
    const next = applySkillOutcome(base, {
      success: false,
      durationMs: 80,
      now: 2000,
    });
    expect(next.useCount).toBe(0);
    expect(next.failureCount).toBe(1);
    expect(next.lastFailedAt).toBe(2000);
    expect(next.totalDurationMs).toBe(80);
  });

  it('连续结果累加：成功率 = 成功 / (成功 + 失败)', () => {
    let s = base;
    s = applySkillOutcome(s, { success: true, durationMs: 10 });
    s = applySkillOutcome(s, { success: true, durationMs: 20 });
    s = applySkillOutcome(s, { success: false, durationMs: 30 });
    expect(s.useCount).toBe(2);
    expect(s.failureCount).toBe(1);
    expect(s.totalDurationMs).toBe(60);
    const rate = s.useCount / (s.useCount + (s.failureCount ?? 0));
    expect(rate).toBeCloseTo(2 / 3, 5);
  });
});
