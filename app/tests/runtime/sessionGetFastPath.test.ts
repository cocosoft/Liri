import { describe, expect, test } from 'bun:test';
import { SessionAgentOps } from '../../src/runtime/api/sessionAgentOps';

function makeOps(options: {
  readMessagesCalls: { count: number };
  updateSession?: () => Promise<void>;
}): SessionAgentOps {
  const metadata = { messageCount: 2, roundCount: 1 };
  const session = {
    id: 's-fast',
    title: 'fast',
    createdAt: new Date(1000),
    updatedAt: new Date(2000),
    metadata,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
    ],
  };
  const persisted = {
    id: 's-fast',
    title: 'fast',
    createdAt: new Date(1000),
    updatedAt: new Date(2000),
    status: 'idle',
    metadata: { ...metadata },
    messages: session.messages,
  };
  return new SessionAgentOps({
      getToolVisibilityOps: () =>
        import('../../src/entrypoints/coreApiAppDepsFacades').then((m) =>
          m.createToolVisibilityOpsFacade()()
        ),    getSessionManager: () => ({ getSession: () => session }) as never,
    getChatManager: () =>
      ({
        getSessionGateway: () => ({
          getSession: async () => persisted,
          updateSession: options.updateSession ?? (async () => undefined),
        }),
      }) as never,
    getSessionMessagesRead: () =>
      ({
        getSessionMessages: async () => {
          options.readMessagesCalls.count += 1;
          return {
            messages: session.messages,
            hasMore: false,
          };
        },
      }) as never,
  } as never);
}

describe('getSession 快速存在性路径', () => {
  test('skipMessageCounts 不读取消息派生，仅返回持久元数据计数', async () => {
    const readMessagesCalls = { count: 0 };
    const ops = makeOps({ readMessagesCalls });
    const info = await ops.getSession('s-fast', { skipMessageCounts: true });
    expect(readMessagesCalls.count).toBe(0);
    expect(info?.id).toBe('s-fast');
    expect(info?.messageCount).toBe(2);
    expect(info?.roundCount).toBe(1);
  });

  test('默认仍从持久层消息派生计数', async () => {
    const readMessagesCalls = { count: 0 };
    const ops = makeOps({ readMessagesCalls });
    await ops.getSession('s-fast');
    expect(readMessagesCalls.count).toBe(1);
  });
});
