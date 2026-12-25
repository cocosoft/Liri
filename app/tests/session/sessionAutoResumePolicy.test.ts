import { describe, expect, it } from 'bun:test';
import {
  buildAutoResumeAttemptMetadata,
  decideSessionAutoResume,
  readAutoResumeState,
} from '../../../packages/service/src/session/kernel/SessionAutoResumePolicy';

describe('会话崩溃恢复策略（DSH session-auto-resume 对齐）', () => {
  it('resume/ask/off 三态、待审批与 settled 保护', () => {
    expect(decideSessionAutoResume({})).toEqual({
      action: 'resume',
      reason: 'allowed',
      nextAttempts: 1,
    });
    expect(
      decideSessionAutoResume({ mode: 'ask', consecutiveAttempts: 0 })
    ).toMatchObject({ action: 'ask', reason: 'ask' });
    expect(decideSessionAutoResume({ mode: 'off' })).toMatchObject({
      action: 'skip',
      reason: 'off',
    });
    expect(decideSessionAutoResume({ hasPendingApproval: true })).toMatchObject(
      { action: 'skip', reason: 'pending-approval' }
    );
    expect(decideSessionAutoResume({ settled: true })).toMatchObject({
      action: 'skip',
      reason: 'settled',
    });
  });

  it('连续尝试达到上限进入 crash-loop ask；超出时间窗重置计数', () => {
    const now = 1_000_000;
    expect(
      decideSessionAutoResume({
        consecutiveAttempts: 3,
        now,
      })
    ).toEqual({
      action: 'ask',
      reason: 'crash-loop',
      nextAttempts: 3,
    });
    expect(
      decideSessionAutoResume({
        consecutiveAttempts: 3,
        lastAttemptAt: now - 2 * 60 * 60 * 1000,
        now,
      })
    ).toEqual({
      action: 'resume',
      reason: 'allowed',
      nextAttempts: 1,
    });
  });

  it('metadata 读取与尝试计数写入保持既有字段', () => {
    const state = readAutoResumeState({
      autoResumeMode: 'ask',
      autoResumeAttempts: 2,
      autoResumeLastAttemptAt: 123,
      autoResumeSettled: true,
      title: 'keep',
    });
    expect(state).toEqual({
      mode: 'ask',
      attempts: 2,
      lastAttemptAt: 123,
      settled: true,
    });
    expect(
      buildAutoResumeAttemptMetadata(
        { title: 'keep', autoResumeAttempts: 2 },
        3,
        999
      )
    ).toEqual({
      title: 'keep',
      autoResumeAttempts: 3,
      autoResumeLastAttemptAt: 999,
    });
    expect(readAutoResumeState({ autoResumeMode: 'bad' }).mode).toBe('resume');
  });
});
