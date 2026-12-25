import { afterEach, describe, expect, it } from 'bun:test';
import { SessionsTool } from '../../../packages/tool-session/src/tool-session/SessionsTool/SessionsTool';
import { registerRuntimeCoreApiProvider } from '../../../packages/service/src/runtime/api/coreApiProvider';

afterEach(() => {
  registerRuntimeCoreApiProvider(undefined);
});

const activeSession = {
  id: 's-target',
  title: 'target',
  createdAt: 1,
  updatedAt: 1,
  status: 'idle',
  metadata: {},
};
const archivedSession = {
  ...activeSession,
  id: 's-archived',
  metadata: { archivedAt: '2026-12-25T00:00:00.000Z' },
};

function makeGateway(sent: string[]) {
  return {
    initialize: async () => {},
    listSessions: async () => [activeSession, archivedSession],
    getSession: async (id: string) =>
      id === 's-target'
        ? activeSession
        : id === 's-archived'
          ? archivedSession
          : null,
    sendMessage: async (id: string) => {
      sent.push(id);
    },
  };
}

describe('SessionsTool 跨会话消息投递/唤醒', () => {
  it('运行中目标返回 queued 回执并透传 sender 归属', async () => {
    const calls: unknown[] = [];
    registerRuntimeCoreApiProvider(() => ({
      deliverSessionMessage: async (sessionId, input) => {
        calls.push({ sessionId, input });
        return { ok: true, delivery: 'queued', inputId: input.inputId };
      },
    }));
    const sent: string[] = [];
    const tool = new SessionsTool(makeGateway(sent) as never);
    const res = await tool.execute(
      {
        action: 'send',
        sessionId: 's-target',
        message: 'hello target',
      } as never,
      { sessionId: 's-sender' } as never
    );
    expect(res.success).toBe(true);
    const data = res.data as {
      delivery: string;
      queued: boolean;
      inputId?: string;
      senderSessionId?: string;
    };
    expect(data.delivery).toBe('queued');
    expect(data.queued).toBe(true);
    expect(data.inputId).toBeDefined();
    expect(data.senderSessionId).toBe('s-sender');
    expect(sent).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sessionId: 's-target',
      input: {
        content: 'hello target',
        source: 'agent:s-sender',
        sourceSessionId: 's-sender',
      },
    });
  });

  it('空闲目标返回 started；归档目标仍被前置拒绝；无 provider 回退 persisted', async () => {
    registerRuntimeCoreApiProvider(() => ({
      deliverSessionMessage: async (_sessionId, input) => ({
        ok: true,
        delivery: 'started',
        inputId: input.inputId,
      }),
    }));
    const sent: string[] = [];
    const tool = new SessionsTool(makeGateway(sent) as never);
    const idle = await tool.execute(
      { action: 'send', sessionId: 's-target', message: 'wake' } as never,
      {} as never
    );
    expect((idle.data as { delivery: string }).delivery).toBe('started');
    const archived = await tool.execute(
      { action: 'send', sessionId: 's-archived', message: 'nope' } as never,
      {} as never
    );
    expect(archived.success).toBe(false);

    registerRuntimeCoreApiProvider(undefined);
    const fallback = await tool.execute(
      {
        action: 'send',
        sessionId: 's-target',
        message: 'persist only',
      } as never,
      {} as never
    );
    expect((fallback.data as { delivery: string }).delivery).toBe('persisted');
    expect(sent).toEqual(['s-target']);
  });
});
