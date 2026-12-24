/**
 * P1-6：检查点回滚必须真正应用并持久化会话消息/metadata/state，
 * 不能只计算 diff 后返回成功。
 */
import { afterEach, describe, expect, it, vi } from 'bun:test';
import { ResumeCoordinator } from '../../src/chat/services/ResumeCoordinator';
import { setSessionGatewayKernelProjectionProvider } from '@modules/session/gateway/kernelProjection';

afterEach(() => {
  setSessionGatewayKernelProjectionProvider(null);
});

const checkpointMessages = [{ id: 'm1', role: 'user', content: 'hello' }];
const currentMessages = [
  { id: 'm1', role: 'user', content: 'hello' },
  { id: 'm2', role: 'assistant', content: 'extra' },
];

function makeSession(id: string, nowMessages: unknown[]) {
  return {
    id,
    title: 'now-title',
    state: 'active',
    metadata: { title: 'now-title' },
    messages: nowMessages,
    createdAt: new Date(1),
    updatedAt: new Date(2),
  } as never;
}

describe('ResumeCoordinator.rollbackToCheckpoint（P1-6）', () => {
  it('回滚后内存会话被替换且调用 replaceMessages / persistSession', async () => {
    const replaceMessages = vi.fn(async () => {});
    const persistSession = vi.fn(async () => {});
    const session = makeSession('sess-rb', currentMessages);
    const sessions = new Map<string, ReturnType<typeof makeSession>>([
      ['sess-rb', session],
    ]);
    const computeDeletedRange = vi.fn(async () => ({
      startSeq: 10,
      endSeq: 20,
    }));
    const projectionCalls: Array<{ id: string; overlay: unknown }> = [];
    setSessionGatewayKernelProjectionProvider(() => ({
      appendProjection: async (id, overlay) => {
        projectionCalls.push({ id, overlay });
        return { ok: true };
      },
    }));
    const checkpointService = {
      getCheckpoint: async () => ({
        id: 'cp-1',
        sessionId: 'sess-rb',
        messages: checkpointMessages,
        metadata: { title: 'cp-title' },
        state: 'active',
        createdAt: 1,
        autoCreated: false,
      }),
      rollbackToCheckpoint: async () => ({
        messages: checkpointMessages,
        metadata: { title: 'cp-title' },
        state: 'active',
        diff: {
          addedMessages: 1,
          removedMessages: 0,
          stateChanged: false,
          metadataChanged: true,
          summary: 'rolled back',
        },
      }),
    };

    const coordinator = new ResumeCoordinator({
      checkpointService: checkpointService as never,
      chatSessions: sessions as never,
      createSession: vi.fn(async () => session) as never,
      loadSession: vi.fn(async () => session) as never,
      replaceMessages: replaceMessages as never,
      persistSession: persistSession as never,
      computeDeletedRange: computeDeletedRange as never,
    });

    const result = await coordinator.rollbackToCheckpoint('cp-1');

    expect(result.session.messages).toEqual(checkpointMessages);
    expect(result.session.title).toBe('cp-title');
    expect(result.session.metadata).toMatchObject({
      title: 'cp-title',
      deletedMessageRanges: [{ startSeq: 10, endSeq: 20 }],
    });
    expect(projectionCalls).toEqual([
      {
        id: 'sess-rb',
        overlay: {
          deletedMessageRanges: [{ startSeq: 10, endSeq: 20 }],
          messageOverrides: {},
        },
      },
    ]);
    expect(result.diff.addedMessages).toBe(1);
    expect(replaceMessages).toHaveBeenCalledWith('sess-rb', checkpointMessages);
    expect(persistSession).toHaveBeenCalled();
    expect(computeDeletedRange).toHaveBeenCalled();
  });
});
