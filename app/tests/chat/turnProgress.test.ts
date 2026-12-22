// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 回合进展账本（P2-2，2026-12-21）
 *
 * 契约：
 * - 有效进展信号（读写成功/测试通过/步骤完成）清零无进展与失败连续计数；
 * - 连续 2 轮同类失败 ⇒ shouldConverge 给出 repeated_failure 建议（converge=false，先纠偏）；
 * - 连续 3 轮无新增进展 ⇒ shouldConverge 给出 no_progress 收敛；
 * - snapshot 可序列化，供事件/指标落盘。
 */

import { describe, expect, test } from 'bun:test';
import {
  TurnProgressTracker,
  shouldConverge,
} from '../../src/chat/turnProgress';

describe('TurnProgressTracker', () => {
  test('有效进展清零无进展/失败连续计数', () => {
    const tracker = new TurnProgressTracker();
    tracker.record({ kind: 'tool_failure', category: 'tool_error' });
    tracker.record({ kind: 'tool_failure', category: 'tool_error' });
    const interrupted = tracker.record({ kind: 'write_success' });
    expect(interrupted.consecutiveNoProgress).toBe(0);
    expect(interrupted.consecutiveSameFailure).toBe(0);
    expect(shouldConverge(interrupted)).toEqual({
      converge: false,
      reason: null,
    });
  });

  test('连续 3 轮无进展 ⇒ no_progress 收敛', () => {
    const tracker = new TurnProgressTracker();
    tracker.record({ kind: 'no_progress' });
    tracker.record({ kind: 'no_progress' });
    const snapshot = tracker.record({ kind: 'no_progress' });
    expect(snapshot.consecutiveNoProgress).toBe(3);
    expect(shouldConverge(snapshot)).toEqual({
      converge: true,
      reason: 'no_progress',
    });
  });

  test('连续 2 轮同类失败 ⇒ 先 repeated_failure 建议而非直接收敛', () => {
    const tracker = new TurnProgressTracker();
    tracker.record({ kind: 'tool_failure', category: 'sandbox_denied' });
    const snapshot = tracker.record({
      kind: 'tool_failure',
      category: 'sandbox_denied',
    });
    expect(snapshot.consecutiveSameFailure).toBe(2);
    expect(shouldConverge(snapshot)).toEqual({
      converge: false,
      reason: 'repeated_failure',
    });
  });

  test('不同失败类别不累计同类失败', () => {
    const tracker = new TurnProgressTracker();
    tracker.record({ kind: 'tool_failure', category: 'tool_error' });
    const snapshot = tracker.record({
      kind: 'tool_failure',
      category: 'not_found',
    });
    expect(snapshot.consecutiveSameFailure).toBe(1);
    expect(snapshot.lastFailureCategory).toBe('not_found');
  });

  test('snapshot 可 JSON 序列化且含计数', () => {
    const tracker = new TurnProgressTracker();
    tracker.record({ kind: 'read_new' });
    tracker.record({ kind: 'test_pass' });
    const snapshot = tracker.record({ kind: 'no_progress' });
    expect(snapshot.totalSignals).toBe(3);
    expect(snapshot.progressSignals).toBe(2);
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });
});
