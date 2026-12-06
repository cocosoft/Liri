// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话级 LRO 中止（2026-12-06，会话 `session_mxbt7dyl9a56812e89` 复盘）。
 *
 * 真机缺陷：用户取消回合后，经典 PDCA 阶段链（LRO）不在 PDL 注册表，
 * `abortSessionStream` 只停了 PDL ⇒ 计划继续执行到 4 分 41 秒后才自行完成。
 */
import { describe, expect, it } from 'bun:test';

import {
  abortSessionOrchestrators,
  selectSessionOrchestrators,
} from '../../src/tasks/lro/sessionAbort';

function fakeOrchestrator(sessionId: string | null) {
  const state = { aborts: 0 };
  return {
    state,
    orchestrator: {
      getSessionId: () => sessionId,
      abort: async () => {
        state.aborts += 1;
      },
    },
  };
}

describe('selectSessionOrchestrators', () => {
  it('只返回匹配会话的编排器', () => {
    const a = fakeOrchestrator('session-a').orchestrator;
    const b = fakeOrchestrator('session-b').orchestrator;
    const none = fakeOrchestrator(null).orchestrator;

    expect(selectSessionOrchestrators([a, b, none], 'session-a')).toEqual([a]);
    expect(selectSessionOrchestrators([a, b, none], 'missing')).toEqual([]);
  });
});

describe('abortSessionOrchestrators', () => {
  it('只中止匹配会话的编排器，并返回命中数', () => {
    const a1 = fakeOrchestrator('session-a');
    const a2 = fakeOrchestrator('session-a');
    const b1 = fakeOrchestrator('session-b');

    const count = abortSessionOrchestrators('session-a', [
      a1.orchestrator,
      a2.orchestrator,
      b1.orchestrator,
    ]);

    expect(count).toBe(2);
    expect(a1.state.aborts).toBe(1);
    expect(a2.state.aborts).toBe(1);
    expect(b1.state.aborts).toBe(0);
  });

  it('无命中 ⇒ 返回 0，不误伤其它会话', () => {
    const b1 = fakeOrchestrator('session-b');
    expect(abortSessionOrchestrators('session-a', [b1.orchestrator])).toBe(0);
    expect(b1.state.aborts).toBe(0);
  });
});
