/**
 * SESS-06（2026-12-20）：HTTP 聊天请求必须透传 `continue_from`。
 *
 * 修复前：`ChatCompletionRequest` 无该字段、构造 `ChatRequest` 时也未透传 ⇒ 前端断线
 * 重试携带的已生成正文被静默丢弃，后端按新请求从头生成（重复输出/重复计费）。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { readRequestBody } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let captured: Record<string, unknown> | null = null;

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
    abortSessionStream: () => {},
  },
  getChatManager: () => ({
    getEventNotificationService: () => ({ on: () => {}, off: () => {} }),
  }),
  chatStream: async function* (req: Record<string, unknown>) {
    captured = req;
    yield { type: 'done', content: '', finishReason: 'stop' };
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  captured = null;
});

const { handleChatCompletions } =
  await import('../../src/infrastructure/http/handlers/chat-handlers');

function makeReq(body: Record<string, unknown>): http.IncomingMessage {
  const bodyJson = JSON.stringify({
    messages: [{ role: 'user', content: '继续' }],
    session_id: 's-1',
    model: 'm',
    stream: true,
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

function makeRes(): { res: http.ServerResponse; status: () => number } {
  const out = { status: 0 };
  const res = {
    destroyed: false,
    writableEnded: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    write: () => true,
    end: () => {
      (res as { writableEnded: boolean }).writableEnded = true;
    },
    on: () => undefined,
    socket: null,
  } as unknown as http.ServerResponse;
  return { res, status: () => out.status };
}

const ctx = {
  readRequestBody,
  broadcastEvent: () => {},
} as unknown as HandlerCtx;

describe('SESS-06：continue_from HTTP 边界透传', () => {
  test('请求体 continue_from ⇒ 透传到 ChatStreamRequest.continue_from', async () => {
    const { res, status } = makeRes();
    const continueFrom = { content: '已生成的前半段', messageId: 'msg-1' };

    await handleChatCompletions(
      ctx,
      makeReq({ continue_from: continueFrom }),
      res
    );

    expect(status()).toBe(200);
    expect(captured?.continue_from).toEqual(continueFrom);
  });
});
