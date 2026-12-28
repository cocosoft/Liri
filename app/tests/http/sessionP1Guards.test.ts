/**
 * SESS-11/12/13（2026-12-20）：会话 HTTP 入口的存在性 / 归属校验与 404 语义。
 *
 * 锁定：
 *  ① rename：title 非字符串 ⇒ 400；会话不可用 ⇒ 404 且不广播 session:renamed；
 *  ② updateSessionMeta：会话不可用 ⇒ 404；
 *  ③ deleteSession：底层 404（跨身份 / 不存在）⇒ HTTP 404 且不广播 session:deleted；
 *  ④ streaming / stop / attach：会话不可用 ⇒ 404（不再 200 假成功）。
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let coreStub: Record<string, unknown>;
let broadcasted: Array<{ event: string; data: unknown }> = [];
const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockImplementation(
  () => coreStub as never
);

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

const { handleRenameSession, handleUpdateSessionMeta, handleDeleteSession } =
  await import('../../src/infrastructure/http/handlers/session-handlers');
const {
  handleSessionStreamingStatus,
  handleStopSessionStream,
  handleAttachStream,
} = await import('../../src/infrastructure/http/handlers/chat-handlers');

function makeReq(url: string, method = 'GET'): http.IncomingMessage {
  return { url, headers: {}, method } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
    on: () => res,
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.body }) };
}

function cloneBaseStub(): Record<string, unknown> {
  return {
    chatManager: {
      canUseSession: async () => false,
      isSessionStreaming: () => false,
      abortSessionStream: () => {},
    },
    getSession: async () => null,
    renameSession: async () => {},
    updateSessionMeta: async () => {},
    deleteSession: async () => {},
  };
}

beforeEach(() => {
  coreStub = cloneBaseStub();
  broadcasted = [];
});

async function callHandler(
  handler: (
    ctx: HandlerCtx,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    id: string
  ) => Promise<void>,
  opts: { body?: string; id?: string; url?: string } = {}
): Promise<{ status: number; body: string; broadcasts: number }> {
  const { res, read } = makeRes();
  const ctx = {
    readRequestBody: async () => opts.body ?? '',
    broadcastEvent: (event: string, data: unknown) => {
      broadcasted.push({ event, data });
    },
  } as unknown as HandlerCtx;
  await handler(
    ctx,
    makeReq(opts.url ?? '/', 'POST'),
    res,
    opts.id ?? 'session-missing'
  );
  return { ...read(), broadcasts: broadcasted.length };
}

describe('SESS-13：rename / updateSessionMeta', () => {
  test('rename：title 非字符串 ⇒ 400（不进入 core 写入）', async () => {
    let called = false;
    coreStub.renameSession = async () => {
      called = true;
    };
    const r = await callHandler(handleRenameSession, {
      body: JSON.stringify({ title: 123 }),
    });
    expect(r.status).toBe(400);
    expect(called).toBe(false);
  });

  test('rename：会话不存在 / 跨身份 ⇒ 404 且不广播 session:renamed', async () => {
    let called = false;
    coreStub.renameSession = async () => {
      called = true;
    };
    const r = await callHandler(handleRenameSession, {
      body: JSON.stringify({ title: 'x' }),
    });
    expect(r.status).toBe(404);
    expect(called).toBe(false);
    expect(r.broadcasts).toBe(0);
  });

  test('rename 成功：广播由 SessionTitling.renameSession 单点负责，handler 不重复广播', async () => {
    coreStub.chatManager = {
      canUseSession: async () => true,
      isSessionStreaming: () => false,
      abortSessionStream: () => {},
    };
    let called = false;
    coreStub.renameSession = async () => {
      called = true;
    };
    const r = await callHandler(handleRenameSession, {
      body: JSON.stringify({ title: 'new' }),
      id: 's1',
    });
    expect(r.status).toBe(200);
    expect(called).toBe(true);
    expect(r.broadcasts).toBe(0);
  });

  test('updateSessionMeta：会话不存在 / 跨身份 ⇒ 404', async () => {
    let called = false;
    coreStub.updateSessionMeta = async () => {
      called = true;
    };
    const r = await callHandler(handleUpdateSessionMeta, {
      body: JSON.stringify({ pinned: true }),
    });
    expect(r.status).toBe(404);
    expect(called).toBe(false);
  });
});

describe('SESS-11：deleteSession 跨身份 / 不存在 ⇒ 404 且不广播', () => {
  test('底层抛 statusCode=404 ⇒ HTTP 404 且不广播 session:deleted', async () => {
    coreStub.deleteSession = async () => {
      const err = new Error('Session does not exist') as Error & {
        statusCode?: number;
      };
      err.statusCode = 404;
      throw err;
    };
    const r = await callHandler(handleDeleteSession);
    expect(r.status).toBe(404);
    expect(r.broadcasts).toBe(0);
  });
});

describe('SESS-12：streaming / stop / attach 存在性与归属校验', () => {
  test('streaming：会话不可用 ⇒ 404', async () => {
    const r = await callHandler(handleSessionStreamingStatus);
    expect(r.status).toBe(404);
  });

  test('stop：会话不可用 ⇒ 404', async () => {
    const r = await callHandler(handleStopSessionStream);
    expect(r.status).toBe(404);
  });

  test('attach：会话不可用 ⇒ 404（不写 SSE 头）', async () => {
    const r = await callHandler(handleAttachStream, {
      url: '/v1/sessions/session-missing/attach?from_seq=0',
    });
    expect(r.status).toBe(404);
  });
});
