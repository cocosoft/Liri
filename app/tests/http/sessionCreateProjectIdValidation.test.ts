/**
 * issue #1889：创建会话接口拒绝路径穿越/非法 projectId，避免 metadata.projectId
 * 进入 ProjectStore.get 形成路径穿越读取。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'node:stream';
import type http from 'node:http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let createCalls = 0;
const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  ensureSessionsLoaded: async () => undefined,
  createSession: async () => {
    createCalls++;
    return { id: 'session_created' };
  },
} as never);

const { handleCreateSession } =
  await import('../../src/infrastructure/http/handlers/sessionCoreHandlers');

afterAll(() => {
  spy.mockRestore();
});

function makeReq(body: string): http.IncomingMessage {
  const stream = Readable.from([Buffer.from(body, 'utf8')]);
  return Object.assign(stream, {
    method: 'POST',
    url: '/',
    headers: {},
  }) as unknown as http.IncomingMessage;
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
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.body }) };
}

const ctx = {
  readRequestBody: async (req: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
  },
  broadcastEvent: () => undefined,
} as unknown as HandlerCtx;

describe('创建会话 projectId 路径段校验（#1889）', () => {
  test('非法 projectId ⇒ 400 且不创建会话', async () => {
    createCalls = 0;
    for (const bad of ['../evil', 'a/b', 'a\\b', 'a..b', 'C:evil', 123]) {
      const { res, read } = makeRes();
      await handleCreateSession(
        ctx,
        makeReq(JSON.stringify({ title: 't', projectId: bad })),
        res
      );
      expect(read().status, String(bad)).toBe(400);
    }
    expect(createCalls).toBe(0);
  });
});
