import { describe, expect, it } from 'bun:test';
import { createChatManagerTAORDeps } from '@modules/query/ChatManagerTAORAdapter';
import type { ChatManagerTAORContext } from '@modules/query/ChatManagerTAORAdapter';

function makeContext(
  order: string[],
  failBarrier = false
): ChatManagerTAORContext {
  return {
    sessionId: 's-taor',
    toolDefinitions: [],
    pendingInteractions: new Map(),
    sendModelRequest: async () => {
      order.push('model');
      return { content: 'ok' };
    },
    persistMessage: async () => {},
    executeTool: async () => {
      order.push('tool');
      return { result: 'done' };
    },
    ensureDurabilityBarrier: async (_sessionId: string, boundary: string) => {
      order.push(`barrier:${boundary}`);
      if (failBarrier) throw new Error(`barrier failed:${boundary}`);
    },
  } as unknown as ChatManagerTAORContext;
}

describe('非流式 TAOR 语义耐久屏障', () => {
  it('模型请求前先执行 before_model_request 屏障，失败时不调用 provider', async () => {
    const order: string[] = [];
    const deps = createChatManagerTAORDeps(makeContext(order));
    const signal = new AbortController().signal;
    for await (const _chunk of deps.callModel(
      [{ role: 'user', content: 'hi' }] as never,
      signal
    )) {
      // drain
    }
    expect(order).toEqual(['barrier:before_model_request', 'model']);

    const failOrder: string[] = [];
    const failing = createChatManagerTAORDeps(makeContext(failOrder, true));
    const gen = failing.callModel(
      [{ role: 'user', content: 'hi' }] as never,
      signal
    );
    await expect(gen.next()).rejects.toThrow(
      'barrier failed:before_model_request'
    );
    expect(failOrder).toEqual(['barrier:before_model_request']);
  });

  it('工具执行前先执行 before_tool_execution 屏障，失败时不执行工具', async () => {
    const order: string[] = [];
    const deps = createChatManagerTAORDeps(makeContext(order));
    const signal = new AbortController().signal;
    const results = await deps.executeTools(
      [{ id: 'c1', name: 'read_file', arguments: { path: 'a.txt' } }],
      signal
    );
    expect(results).toHaveLength(1);
    expect(order).toEqual(['barrier:before_tool_execution', 'tool']);

    const failOrder: string[] = [];
    const failing = createChatManagerTAORDeps(makeContext(failOrder, true));
    await expect(
      failing.executeTools(
        [{ id: 'c2', name: 'read_file', arguments: { path: 'b.txt' } }],
        signal
      )
    ).rejects.toThrow('barrier failed:before_tool_execution');
    expect(failOrder).toEqual(['barrier:before_tool_execution']);
  });
});
