/**
 * P1（2026-12-02）：`chat_mode='research'` 不得在普通聊天流内静默执行。
 *
 * 研究模式由独立端点 `/v1/research/start` 承接（候选生成 + 对抗评审编排）；
 * 普通聊天流此前把 `research` 当 `auto` 兜底 ⇒ 用户以为在跑研究、实际是普通问答。
 * 本用例锁住接线：显式 `research` ⇒ **400 + RESEARCH_MODE_REQUIRES_ENDPOINT**，
 * 且不进入 `coreAPI.chat`；其余模式 / 缺省不受影响。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';

import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { readRequestBody } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

/** `coreAPI.chat` 调用次数（应被 400 拦下时为 0） */
let chatCalls = 0;

const coreAPIStub = {
  // 2026-12-27（P1-2 切片 7）：handler 经组合根门面取请求归一化能力
  getChatRequestOps: () =>
    import('../../src/entrypoints/coreApiAppDepsFacades').then((m) =>
      m.createChatRequestOpsFacade()()
    ),
  chatManager: {
    canUseSession: async () => true,
    getSessions: () => [{ id: 's-1', metadata: {} }],
    getSessionGateway: () => ({
      getSession: async () => ({ id: 's-1', metadata: {} }),
    }),
  },
  chat: async () => {
    chatCalls += 1;
    return { content: 'ok', finishReason: 'stop' };
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  chatCalls = 0;
});

const { handleChatCompletions } =
  await import('../../src/infrastructure/http/handlers/chat-handlers');

function makeReq(body: Record<string, unknown>): http.IncomingMessage {
  const bodyJson = JSON.stringify({
    messages: [{ role: 'user', content: 'hi' }],
    session_id: 's-1',
    model: 'm',
    ...body,
  });
  return {
    url: '/v1/chat/completions',
    headers: {},
    method: 'POST',
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(bodyJson));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  status: () => number;
  body: () => string;
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
    on: () => undefined,
    write: () => true,
    socket: null,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status, body: () => out.body };
}

const ctx = {
  readRequestBody,
  broadcastEvent: () => {},
} as unknown as HandlerCtx;

describe('P1：研究模式必须走独立端点', () => {
  test('显式 research ⇒ 400，且不进入 chat（附可行动文案）', async () => {
    const { res, status, body } = makeRes();

    await handleChatCompletions(ctx, makeReq({ chat_mode: 'research' }), res);

    expect(status()).toBe(400);
    expect(chatCalls).toBe(0);
    const payload = JSON.parse(body());
    expect(payload.error.code).toBe('RESEARCH_MODE_REQUIRES_ENDPOINT');
    expect(payload.error.message).toContain('/v1/research/start');
  });

  test('大小写 / 空白变体同样拦截（与 isChatMode 同口径）', async () => {
    const { res, status } = makeRes();

    await handleChatCompletions(ctx, makeReq({ chat_mode: ' Research ' }), res);

    expect(status()).toBe(400);
    expect(chatCalls).toBe(0);
  });

  test('其余合法模式与缺省 ⇒ 放行（行为不变）', async () => {
    for (const chatMode of ['auto', 'deep', 'code', 'creative', undefined]) {
      chatCalls = 0;
      const { res, status } = makeRes();

      await handleChatCompletions(
        ctx,
        makeReq(chatMode === undefined ? {} : { chat_mode: chatMode }),
        res
      );

      expect(status()).toBe(200);
      expect(chatCalls).toBe(1);
    }
  });
});
