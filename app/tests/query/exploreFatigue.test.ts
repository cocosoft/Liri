// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R1（2026-12-08）：探索疲劳判定。
 *
 * 真机 `session_mxene16h360a2fef4b`：判断题需要跨模块取证，第 8 轮即被判"探索疲劳"
 * 并收到"立即停止搜索"（5 次），模型 thinking 明确写还想确认事实。现口径：
 * - 窗口 12 轮、其中 ≥8 轮探索才可能触发（12 轮内不打扰）；
 * - 本轮已产出实质文字结论（≥200 字）⇒ 不算疲劳；
 * - 本轮有写类型工具 ⇒ 不算疲劳。
 */
import { describe, expect, it } from 'bun:test';
import { isExploreFatigue } from '@modules/query/ReActLoop';

const windowOf = (exploreRounds: number, total = 12): boolean[] =>
  Array.from({ length: total }, (_, i) => i < exploreRounds);

describe('isExploreFatigue（R1）', () => {
  it('11 轮内不触发（窗口未满）', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(11, 11),
        fatigueRounds: 11,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
      })
    ).toBe(false);
  });

  it('12 轮且 ≥8 轮探索、无产出 ⇒ 触发', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(8),
        fatigueRounds: 8,
        roundHasProductive: false,
        roundHasSubstantiveText: false,
      })
    ).toBe(true);
  });

  it('本轮已给出实质文字结论 ⇒ 不触发（阶段结论即进展）', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(12),
        fatigueRounds: 12,
        roundHasProductive: false,
        roundHasSubstantiveText: true,
      })
    ).toBe(false);
  });

  it('本轮有写类型工具 ⇒ 不触发', () => {
    expect(
      isExploreFatigue({
        exploreWindow: windowOf(12),
        fatigueRounds: 12,
        roundHasProductive: true,
        roundHasSubstantiveText: false,
      })
    ).toBe(false);
  });
});
