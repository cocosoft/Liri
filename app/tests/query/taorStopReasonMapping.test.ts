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
});
