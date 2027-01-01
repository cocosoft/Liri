/**
 * #2879：写前落盘 POST /v1/sessions/:id/messages 必须等待真正持久化完成再回 200。
 *
 * 锁定：
 *  ① handler 在 chatManager.addMessage Promise 完成前不写响应；透传 throwOnError:true；
 *  ② 持久化失败 ⇒ 500（outbox 可重试），不能误回 200；
 *  ③ 幂等只认已落盘消息，并用 { messageId } 单条查询（不拉全量历史）；
 *  ④ 仅内存存在同 id（未落盘）不短路为 idempotent，必须重新落盘。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let persisted: Array<{ id: string }> = [];
let addCalls: Array<{ sid: string; messageId: string; options?: unknown }> = [];
let messageQueries: unknown[] = [];
let addImpl: (
  sid: string,
  message: { id: string },
  options?: unknown
) => Promise<void>;

const chatManagerStub = {
  getSessionMessages: () => [{ id: 'm1' }], // 仅内存存在；handler 不应据此判已落盘
  addMessage: (
    sid: string,
    message: { id: string },
    options?: { throwOnError?: boolean }
  ) => {
    addCalls.push({ sid, messageId: message.id, options });
    return addImpl(sid, message, options);
  },
};

const coreAPIStub = {
  ensureSessionsLoaded: async (): Promise<void> => {},
  getSession: async (): Promise<{ id: string }> => ({ id: 's1' }),
  getSessionMessages: async (
    _sid: string,
    query?: { messageId?: string }
  ): Promise<{ messages: Array<{ id: string }>; hasMore: boolean }> => {
    messageQueries.push(query);
    const hit = query?.messageId
      ? persisted.filter((m) => m.id === query.messageId)
      : persisted;
    return { messages: hit, hasMore: false };
  },
  getChatManager: () => chatManagerStub,
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

beforeEach(() => {
  persisted = [];
  addCalls = [];
  messageQueries = [];
  addImpl = async () => {};
});

const { handleAddSessionMessage } = await import(
  '../../src/infrastructure/http/handlers/sessionMutationHandlers'
);

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    get headersSent() {
      return out.status !== 0;
    },
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
    setHeader: () => {},
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.body }) };
}

const ctx = {
  readRequestBody: async () =>
    JSON.stringify({
      id: 'm1',
      role: 'user',
      content: 'hello',
      timestamp: Date.now(),
    }),
} as unknown as HandlerCtx;

const req = { headers: {}, method: 'POST' } as unknown as http.IncomingMessage;

describe('#2879 写前落盘：POST /v1/sessions/:id/messages', () => {
  test('等待 addMessage 持久化完成前不返回响应，并透传 throwOnError', async () => {
    let release!: () => void;
    addImpl = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });

    const { res, read } = makeRes();
    const pending = handleAddSessionMessage(ctx, req, res, 's1');
    for (let i = 0; i < 20 && addCalls.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(addCalls).toHaveLength(1);
    expect(addCalls[0]?.options).toEqual({ throwOnError: true });
    expect(read().status).toBe(0);

    release();
    await pending;
    expect(read().status).toBe(200);
    expect(JSON.parse(read().body)).toMatchObject({
      success: true,
      idempotent: false,
      messageId: 'm1',
    });
  });

  test('持久化失败返回 500（不误回 200），outbox 可重试', async () => {
    addImpl = async () => {
      throw new Error('disk full');
    };
    const { res, read } = makeRes();
    await handleAddSessionMessage(ctx, req, res, 's1');
    expect(read().status).toBe(500);
  });

  test('已落盘消息按 messageId 单条查询返回 idempotent，不调用 addMessage', async () => {
    persisted = [{ id: 'm1' }];
    const { res, read } = makeRes();
    await handleAddSessionMessage(ctx, req, res, 's1');
    expect(read().status).toBe(200);
    expect(JSON.parse(read().body)).toMatchObject({
      success: true,
      idempotent: true,
    });
    expect(addCalls).toHaveLength(0);
    expect(messageQueries[0]).toEqual({ messageId: 'm1' });
  });

  test('仅内存存在同 id（未落盘）不短路，仍执行落盘', async () => {
    persisted = [];
    const { res, read } = makeRes();
    await handleAddSessionMessage(ctx, req, res, 's1');
    expect(read().status).toBe(200);
    expect(JSON.parse(read().body)).toMatchObject({
      success: true,
      idempotent: false,
    });
    expect(addCalls).toHaveLength(1);
    expect(messageQueries[0]).toEqual({ messageId: 'm1' });
  });
});
