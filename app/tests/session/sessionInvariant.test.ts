// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话事件不变量与状态归约（P1-1，2026-12-21）
 *
 * 纯函数契约：
 * - 合法事件流归约出稳定的会话回放状态；
 * - 挂起期间不得开新 turn、挂起轮不得写 turn/end、批准续跑必须同 turn；
 * - 重复工具结果、未收口请求、非法迁移、压缩负收益均被拒绝并给出结构化违规。
 */

import { describe, expect, test } from 'bun:test';
import type { LiriEvent } from '@modules/session/types/events';
import type { LiriEventMap } from '@modules/session/types/eventPayloads';
import {
  createInitialSessionReplayState,
  reduceSessionReplayState,
  replaySessionEvents,
  validateSessionEvent,
} from '@openliri/service/session/state/sessionInvariant';

function ev<T extends LiriEvent['type']>(
  type: T,
  seq: number,
  data: LiriEventMap[T],
  sessionId = 'session_invariant'
): LiriEvent<T> {
  return {
    type,
    schemaVersion: 1,
    seq,
    time: seq * 1000,
    sessionId,
    data,
  };
}

describe('sessionInvariant / replaySessionEvents', () => {
  test('合法挂起→续跑→工具结果→收口流无违规', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('assistant/tool_call', 2, {
        toolCallId: 'call-1',
        name: 'powershell',
        args: { command: 'echo ok' },
      }),
      ev('session/suspension', 3, {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev('session/suspension', 4, {
        phase: 'resumed',
        turn: 1,
      }),
      ev('request/start', 5, { turn: 1, reason: 'chat' }),
      ev('request/end', 6, {
        outcome: 'success',
        requestId: 5,
        turn: 1,
      }),
      ev('context/compaction', 7, {
        phase: 'done',
        beforeTokens: 1000,
        afterTokens: 600,
        summary: 'valid summary',
      }),
      ev('tool/result', 8, {
        callSeq: 2,
        toolCallId: 'call-1',
        result: 'ok',
      }),
      ev('turn/end', 9, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations).toEqual([]);
    expect(result.state.openTurnId).toBeNull();
    expect(result.state.suspendedTurnId).toBeNull();
    expect(result.state.sessionStatus).toBe('idle');
    expect(result.state.toolResults.has('call:2')).toBe(true);
    expect(result.state.requestOpen.size).toBe(0);
  });

  test('挂起期间新 turn/start 被拒', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('session/suspension', 2, {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev('turn/start', 3, { turn: 2 }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toContain(
      'TURN_START_WHILE_SUSPENDED'
    );
    expect(result.state.openTurnId).toBe(1);
    expect(result.state.suspendedTurnId).toBe(1);
    expect(result.state.sessionStatus).toBe('requires_action');
  });

  test('挂起轮写 turn/end 被拒', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('session/suspension', 2, {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev('turn/end', 3, { turn: 1, finishReason: 'canceled' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toContain(
      'SUSPENDED_TURN_ENDED'
    );
    expect(result.state.openTurnId).toBe(1);
    expect(result.state.suspendedTurnId).toBe(1);
  });

  test('同调用重复 tool/result 被拒且状态不重复登记', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('assistant/tool_call', 2, {
        toolCallId: 'call-1',
        name: 'file_read',
        args: {},
      }),
      ev('tool/result', 3, {
        callSeq: 2,
        toolCallId: 'call-1',
        result: 'first',
      }),
      ev('tool/result', 4, {
        callSeq: 2,
        toolCallId: 'call-1',
        result: 'second',
      }),
      ev('turn/end', 5, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toEqual([
      'DUPLICATE_TOOL_RESULT',
    ]);
    expect(result.state.toolResults.size).toBe(1);
    expect(result.state.toolResults.has('call:2')).toBe(true);
    expect(result.state.openTurnId).toBeNull();
  });

  test('批准续跑必须与挂起 turn 相同', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('session/suspension', 2, {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev('session/suspension', 3, { phase: 'resumed', turn: 2 }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toContain(
      'SUSPENSION_TURN_MISMATCH'
    );
    expect(result.state.suspendedTurnId).toBe(1);
  });

  test('未收口 request 在回放收尾被检出', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('request/start', 2, { turn: 1, reason: 'chat' }),
      ev('turn/end', 3, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toContain('REQUEST_UNCLOSED');
    expect(result.state.requestOpen.has(2)).toBe(true);
  });

  test('无 turn/start 的 turn/end 属非法迁移', () => {
    const events = [ev('turn/end', 1, { turn: 1, finishReason: 'stop' })];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toContain(
      'ILLEGAL_TRANSITION'
    );
  });

  test('压缩 done 但体积未降被拒', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('context/compaction', 2, {
        phase: 'done',
        beforeTokens: 100,
        afterTokens: 120,
        summary: 'valid summary',
      }),
      ev('turn/end', 3, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toEqual([
      'COMPACTION_NON_MONOTONIC',
    ]);
  });

  test('callSeq 非正数时以 toolCallId 区分结果，不误报重复', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('assistant/tool_call', 2, {
        toolCallId: 'call-a',
        name: 'read_file',
        args: { path: 'a.txt' },
      }),
      ev('assistant/tool_call', 3, {
        toolCallId: 'call-b',
        name: 'read_file',
        args: { path: 'b.txt' },
      }),
      ev('tool/result', 4, {
        callSeq: -1,
        toolCallId: 'call-a',
        result: 'a',
      }),
      ev('tool/result', 5, {
        callSeq: -1,
        toolCallId: 'call-b',
        result: 'b',
      }),
      ev('turn/end', 6, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations).toEqual([]);
    expect(result.state.toolResults.size).toBe(2);
  });

  test('审批占位 tool/result 不占终态：批准后真实结果合法且仅登记终态', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('assistant/tool_call', 2, {
        toolCallId: 'call-approval',
        name: 'powershell',
        args: { command: 'echo ok' },
      }),
      ev('session/suspension', 3, {
        phase: 'suspended',
        turn: 1,
        terminationReason: 'awaiting_approval',
      }),
      ev('session/suspension', 4, { phase: 'resumed', turn: 1 }),
      ev('tool/result', 5, {
        callSeq: 2,
        toolCallId: 'call-approval',
        result: JSON.stringify({ pendingApproval: true }),
      }),
      ev('tool/result', 6, {
        callSeq: 2,
        toolCallId: 'call-approval',
        result: 'real result',
      }),
      ev('turn/end', 7, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations).toEqual([]);
    expect(result.state.toolResults.has('call:2')).toBe(true);
    expect(result.state.toolResults.size).toBe(1);
  });

  test('历史审批占位形态（status-only / [OK] 前缀）同样不占终态', () => {
    for (const placeholder of [
      JSON.stringify({ status: 'awaiting_approval' }),
      `[OK]\n${JSON.stringify({ status: 'awaiting_approval' })}`,
    ]) {
      const events = [
        ev('turn/start', 1, { turn: 1 }),
        ev('assistant/tool_call', 2, {
          toolCallId: 'call-approval',
          name: 'file_write',
          args: {},
        }),
        ev('tool/result', 3, {
          callSeq: 2,
          toolCallId: 'call-approval',
          result: placeholder,
        }),
        ev('tool/result', 4, {
          callSeq: 2,
          toolCallId: 'call-approval',
          result: 'real result',
        }),
        ev('turn/end', 5, { turn: 1, finishReason: 'stop' }),
      ];
      const result = replaySessionEvents(events);
      expect(result.violations).toEqual([]);
      expect(result.state.toolResults.has('call:2')).toBe(true);
      expect(result.state.toolResults.size).toBe(1);
    }
  });

  test('审批占位后真实结果仍重复出现时按终态去重键拒绝', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('assistant/tool_call', 2, {
        toolCallId: 'call-approval',
        name: 'powershell',
        args: { command: 'echo ok' },
      }),
      ev('tool/result', 3, {
        callSeq: 2,
        toolCallId: 'call-approval',
        result: JSON.stringify({ pendingApproval: true }),
      }),
      ev('tool/result', 4, {
        callSeq: 2,
        toolCallId: 'call-approval',
        result: 'real result',
      }),
      ev('tool/result', 5, {
        callSeq: 2,
        toolCallId: 'call-approval',
        result: 'second real result',
      }),
      ev('turn/end', 6, { turn: 1, finishReason: 'stop' }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toEqual([
      'DUPLICATE_TOOL_RESULT',
    ]);
    expect(result.state.toolResults.size).toBe(1);
  });

  test('P2：未挂起孤儿轮次允许 expired/abandoned 收口再 turn/end', () => {
    for (const phase of ['expired', 'abandoned'] as const) {
      const events = [
        ev('turn/start', 1, { turn: 1 }),
        ev('session/suspension', 2, { phase, turn: 1 }),
        ev('turn/end', 3, { turn: 1, finishReason: 'canceled' }),
      ];
      const result = replaySessionEvents(events);
      expect(result.violations).toEqual([]);
      expect(result.state.openTurnId).toBeNull();
      expect(result.state.sessionStatus).toBe('idle');
    }
  });

  test('P2：未挂起轮次仍拒绝 resumed 收口', () => {
    const events = [
      ev('turn/start', 1, { turn: 1 }),
      ev('session/suspension', 2, { phase: 'resumed', turn: 1 }),
    ];
    const result = replaySessionEvents(events);
    expect(result.violations.map((v) => v.code)).toContain(
      'ILLEGAL_TRANSITION'
    );
  });

  test('validateSessionEvent 不修改输入状态；reduceSessionReplayState 返回新状态', () => {
    const state = createInitialSessionReplayState('session_invariant');
    const startEvent = ev('turn/start', 1, { turn: 1 });
    expect(validateSessionEvent(state, startEvent)).toBeNull();
    const next = reduceSessionReplayState(state, startEvent);
    expect(state.openTurnId).toBeNull();
    expect(next.openTurnId).toBe(1);
    expect(next.lastSeq).toBe(1);
    expect(next).not.toBe(state);
  });
});
