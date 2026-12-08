// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * R3（2026-12-08）：预算 60% 的中期结论提示。
 *
 * 真机 `session_mxene16h360a2fef4b`：第 1、2 回合均以 `max_turns` 收尾，
 * 模型自述"用盘查仓库替代了回答问题"。本用例钉住触发条件：
 * - 60% 之前不打扰；
 * - 到达 60% 触发一次；
 * - 已提示过 / 已进入强制收尾 / 上限为 0 ⇒ 不再注入。
 */
import { describe, expect, it } from 'bun:test';
import { shouldInjectMidtermConclusion } from '../../src/chat/agentPreReasoning.js';

describe('shouldInjectMidtermConclusion（R3）', () => {
  it('30 轮上限：17 轮不触发，18 轮触发', () => {
    const base = {
      maxIterations: 30,
      alreadyPrompted: false,
      convergePrompted: false,
    };
    expect(shouldInjectMidtermConclusion({ ...base, toolTurnCount: 17 })).toBe(
      false
    );
    expect(shouldInjectMidtermConclusion({ ...base, toolTurnCount: 18 })).toBe(
      true
    );
  });

  it('已提示过 / 已进入强制收尾 ⇒ 不重复注入', () => {
    const base = { toolTurnCount: 25, maxIterations: 30 };
    expect(
      shouldInjectMidtermConclusion({
        ...base,
        alreadyPrompted: true,
        convergePrompted: false,
      })
    ).toBe(false);
    expect(
      shouldInjectMidtermConclusion({
        ...base,
        alreadyPrompted: false,
        convergePrompted: true,
      })
    ).toBe(false);
  });

  it('上限为 0（禁用）⇒ 不注入', () => {
    expect(
      shouldInjectMidtermConclusion({
        toolTurnCount: 10,
        maxIterations: 0,
        alreadyPrompted: false,
        convergePrompted: false,
      })
    ).toBe(false);
  });
});
