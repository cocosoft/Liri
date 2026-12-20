/**
 * 2026-12-20 P2 收口回归：
 * - steer：先入参校验再限流（无效请求不消耗配额）；错误体统一 `{ error: { code, message } }`
 * - truncate：畸形 JSON 返回 400 而非 500
 * - attach：回放阶段断开不留死订阅（不占配额）
 * - sse Last-Event-ID：后端重启后旧游标不导致永久漏发
 * - sessionId 格式：允许渠道冒号 id，仍拒绝路径穿越
 */
import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import { isValidSessionIdFormat } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleSteerSession } from '../../src/infrastructure/http/handlers/steer-handlers';
import { handleTruncateMessages } from '../../src/infrastructure/http/handlers/message-handlers';
import { handleAttachStream } from '../../src/infrastructure/http/handlers/chat-handlers';
import {
  __resetAttachHubForTest,
  beginRun,
  hasSubscribers,
} from '../../src/infrastructure/http/handlers/streamAttachHub';
import {
  broadcastEvent,
  handleEvents,
  stopSSE,
} from '../../src/infrastructure/http/LocalHTTPServiceSSE';

const coreAPIStub = {
  truncateMessages: async () => ({ deletedMessageIds: [] }),
};
const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);

afterAll(() => {
  spy.mockRestore();
});

function makeReq(body: string, url = '/'): http.IncomingMessage {
  return {
    url,
    headers: { 'content-length': String(Buffer.byteLength(body)) },
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(body));
      if (event === 'end') cb();
      return this;
    },
  } as unknown as http.IncomingMessage;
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

describe('P2：steer 校验/限流/错误体', () => {
  test('无效请求不消耗限流配额，且错误体为结构化 error.message', async () => {
    for (let i = 0; i < 6; i++) {
      const { res, read } = makeRes();
      await handleSteerSession(
        makeReq('{}'),
        res,
        {} as never,
        'steer-session-p2'
      );
      const r = read();
      expect(r.status).toBe(400);
      const parsed = JSON.parse(r.body) as {
        error: { code?: string; message?: string };
      };
      expect(parsed.error.message).toBe('Missing message');
    }
    // 第 7 次合法请求不应因前面无效请求被判 429
    const { res, read } = makeRes();
    await handleSteerSession(
      makeReq(JSON.stringify({ message: 'hello' })),
      res,
      {} as never,
      'steer-session-p2'
    );
    expect(read().status).not.toBe(429);
  });

  test('畸形 JSON ⇒ 400（非 500）', async () => {
    const { res, read } = makeRes();
    await handleSteerSession(
      makeReq('{bad'),
      res,
      {} as never,
      'steer-session-bad-json'
    );
    expect(read().status).toBe(400);
  });
});

describe('P2：truncate 畸形 JSON', () => {
  test('畸形或 null body ⇒ 400', async () => {
    for (const body of ['{bad', 'null']) {
      const { res, read } = makeRes();
      const ctx = { readRequestBody: async () => body } as never;
      await handleTruncateMessages(ctx, makeReq(''), res, 'sess-trunc');
      expect(read().status).toBe(400);
    }
  });
});

describe('P2：attach 回放期间断开不留死订阅', () => {
  beforeEach(() => {
    __resetAttachHubForTest();
  });

  test('回放写帧时客户端断开 ⇒ 不登记 sink（不占 ATTACH_MAX_SUBSCRIBERS）', async () => {
    const SID = 'attach-close-race';
    const run = beginRun(SID, 'run-1');
    run.publish('data: {"n":1}\n\n');

    let closeCb: (() => void) | undefined;
    let status = 0;
    let body = '';
    const state = { destroyed: false, writableEnded: false };
    const res = {
      get destroyed() {
        return state.destroyed;
      },
      get writableEnded() {
        return state.writableEnded;
      },
      writableLength: 0,
      socket: { setNoDelay: () => {} },
      writeHead: (code: number) => {
        status = code;
      },
      write: () => {
        // 回放 attach_meta 时模拟客户端断开
        if (closeCb && !state.destroyed) {
          state.destroyed = true;
          closeCb();
        }
        return true;
      },
      end: (chunk?: string) => {
        body += chunk ?? '';
        state.writableEnded = true;
      },
      on: (event: string, cb: () => void) => {
        if (event === 'close') closeCb = cb;
        return res;
      },
    } as unknown as http.ServerResponse;

    await handleAttachStream(
      {} as never,
      makeReq('', `/v1/sessions/${SID}/attach?from_seq=0`),
      res,
      SID
    );

    expect(status).toBe(200);
    expect(body).toBe('');
    expect(hasSubscribers(SID)).toBe(false);
  });
});

describe('P2：SSE 旧游标（后端重启）不永久漏发', () => {
  beforeEach(() => stopSSE());
  afterAll(() => stopSSE());

  test('Last-Event-ID 超出当前事件范围 ⇒ 按新连接从头补发', async () => {
    broadcastEvent('a', { n: 1 });
    broadcastEvent('b', { n: 2 });

    const chunks: string[] = [];
    const res = {
      writeHead: () => undefined,
      flushHeaders: () => undefined,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
      end: () => undefined,
    } as unknown as http.ServerResponse;
    await handleEvents(
      {
        url: '/',
        headers: { 'last-event-id': '999' },
        on: () => undefined,
      } as unknown as http.IncomingMessage,
      res
    );
    const joined = chunks.join('');
    expect(joined).toContain('event: a');
    expect(joined).toContain('event: b');
  });
});

describe('P2：sessionId 格式允许渠道冒号 id', () => {
  test('c2c:/group: 通过；路径穿越仍拒绝', () => {
    expect(isValidSessionIdFormat('c2c:abcdef')).toBe(true);
    expect(isValidSessionIdFormat('group:12345')).toBe(true);
    expect(isValidSessionIdFormat('session_abc-1')).toBe(true);
    expect(isValidSessionIdFormat('../etc/passwd')).toBe(false);
    expect(isValidSessionIdFormat('a/b')).toBe(false);
    expect(isValidSessionIdFormat('')).toBe(false);
  });
});
