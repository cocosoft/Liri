// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 重复工具调用收敛（P2-1，2026-12-21）
 *
 * 第 5 次同参调用必须走既有 requestForceConverge 机制（不新造终止原因），
 * 并且前 4 次不得提前收敛。
 */

import { describe, expect, it } from 'bun:test';
import { ToolCallCorrection } from '../../src/chat/manager/toolCallCorrection';

describe('重复工具调用收敛接入', () => {
  it('第 5 次同参调用触发 requestForceConverge（非相邻重复也累计）', () => {
    const reminders: string[] = [];
    const convergeReasons: string[] = [];
    const guard = new ToolCallCorrection({
      argsKey: (input: Record<string, unknown>) => JSON.stringify(input),
      getToolTurn: () => 1,
      getSessionId: () => 's-repeat',
      pushReminder: (text: string) => reminders.push(text),
      markCorrectionPending: () => {},
      requestForceConverge: (reason: string) => convergeReasons.push(reason),
    } as never);
    const call = { name: 'grep', input: { pattern: 'x' } };
    // 插入不同调用避免所有轮都是"相邻完全相同"
    const rounds = [call, { name: 'glob', input: { pattern: '*' } }];
    for (let i = 0; i < 4; i++) {
      guard.evaluate(rounds);
      expect(convergeReasons).toHaveLength(0);
    }
    guard.evaluate([call, { name: 'glob', input: { pattern: '*' } }]);
    expect(convergeReasons.length).toBe(1);
    expect(typeof convergeReasons[0]).toBe('string');
    expect(reminders.length).toBeGreaterThan(0);
  });

  it('按 toolCallId 区分新读取与重复读取，供 TurnProgress 判定进展', () => {
    const guard = new ToolCallCorrection({
      argsKey: (input: Record<string, unknown>) => JSON.stringify(input),
      getToolTurn: () => 1,
      getSessionId: () => 's-novelty',
      pushReminder: () => {},
      markCorrectionPending: () => {},
    });
    guard.evaluate([
      { id: 'r1', name: 'file_read', input: { path: 'a.txt' } },
    ] as never);
    const first = guard.getLastTurnReadNovelty();
    expect(first.newReadCallIds.has('r1')).toBe(true);
    expect(first.repeatedReadCallIds.size).toBe(0);

    guard.evaluate([
      { id: 'r2', name: 'file_read', input: { path: 'a.txt' } },
    ] as never);
    const second = guard.getLastTurnReadNovelty();
    expect(second.newReadCallIds.size).toBe(0);
    expect(second.repeatedReadCallIds.has('r2')).toBe(true);
  });
});
