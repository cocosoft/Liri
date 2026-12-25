import { describe, expect, it } from 'bun:test';
import {
  readAutoResumeState,
  summarizeRecoveryCandidateDecision,
} from '../../../packages/service/src/session/kernel/SessionAutoResumePolicy';
import { SessionTitling } from '../../../packages/service/src/runtime/api/sessionTitling';

function makeTitling() {
  const memory: any = {
    id: 's-rec',
    title: 't',
    metadata: {
      autoResumeMode: 'resume',
      autoResumeAttempts: 3,
      autoResumeLastAttemptAt: 123,
      metadataRevision: 4,
    },
    updatedAt: new Date(0),
  };
  const stored: any = {
    id: 's-rec',
    title: 't',
    metadata: { ...memory.metadata },
  };
  const titling = new SessionTitling({
    getChatManager: () =>
      ({
        getSessions: () => [memory],
        getSessionGateway: () => ({
          getSession: async () => stored,
          updateSession: async (next: any) => {
            Object.assign(stored, JSON.parse(JSON.stringify(next)));
          },
        }),
      }) as never,
  });
  return { titling, memory, stored };
}

describe('恢复候选决策元数据与策略状态', () => {
  it('候选摘要对实时待审批优先返回 skip pending-approval', () => {
    const state = {
      mode: 'resume' as const,
      attempts: 0,
      settled: false,
    };
    expect(summarizeRecoveryCandidateDecision(state, 2)).toEqual({
      action: 'skip',
      reason: 'pending-approval',
      pendingApprovals: 2,
    });
    expect(summarizeRecoveryCandidateDecision(state, 0)).toEqual({
      action: 'resume',
      reason: 'allowed',
      pendingApprovals: 0,
    });
  });

  it('setRecoveryDecision 可设置模式/重置计数/标记 settled 并同步 revision', async () => {
    const { titling, memory, stored } = makeTitling();
    await titling.updateSessionMeta('s-rec', {
      autoResumeMode: 'ask',
      autoResumeAttempts: 0,
      autoResumeLastAttemptAt: 0,
      autoResumeSettled: true,
      expectedMetadataRevision: 4,
    });
    expect(readAutoResumeState(memory.metadata)).toEqual({
      mode: 'ask',
      attempts: 0,
      lastAttemptAt: 0,
      settled: true,
    });
    expect(readAutoResumeState(stored.metadata)).toEqual({
      mode: 'ask',
      attempts: 0,
      lastAttemptAt: 0,
      settled: true,
    });
    expect(memory.metadata.metadataRevision).toBe(5);
    expect(stored.metadata.metadataRevision).toBe(5);
  });
});
