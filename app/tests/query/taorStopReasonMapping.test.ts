// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * TAOR 停止原因 → 统一终止原因（2026-12-06，INV-EC-C2）。
 *
 * 真机 `session_mxaxhbevc6e723c708`：轮次上限/断路器被折叠成 `aborted`
 * ⇒ 收尾文案误报"已按你的请求停止"。本用例锁定系统侧终止必须保留各自原因。
 */
import { describe, expect, it } from 'bun:test';
import { mapTaorStopReasonToTermination } from '@modules/query';

describe('mapTaorStopReasonToTermination', () => {
  it('系统侧终止不得折叠成 aborted', () => {
    expect(mapTaorStopReasonToTermination('max_turns')).toBe('max_turns');
    expect(mapTaorStopReasonToTermination('budget_exhausted')).toBe(
      'budget_exhausted'
    );
    expect(mapTaorStopReasonToTermination('circuit_breaker')).toBe(
      'circuit_breaker'
    );
  });

  it('用户中止仍映射 aborted；等待审批优先于 stopReason', () => {
    expect(mapTaorStopReasonToTermination('aborted')).toBe('aborted');
    expect(
      mapTaorStopReasonToTermination('completed', 'awaiting_approval')
    ).toBe('awaiting_approval');
  });

  it('2026-12-11：收敛相位优先于 stopReason（TAOR 的 onMaxIterations 置 max_turns）', () => {
    // 骨架收敛也走 `onMaxIterations()` ⇒ TAOR stopReason='max_turns'
    // 修复前会折叠成"轮次耗尽"（app 侧同日已修，TAOR 路径此前漏了）
    for (const phase of [
      'exploration_fatigue',
      'explore_budget_exhausted',
      'read_reexplore',
    ] as const) {
      expect(mapTaorStopReasonToTermination('max_turns', phase)).toBe(phase);
    }
  });

  it('2026-12-11：`yielded` 让出不得记成 completed', () => {
    expect(mapTaorStopReasonToTermination('completed', 'yielded')).toBe(
      'yielded'
    );
  });
});
