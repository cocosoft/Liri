/**
 * P2：resume SSE 帧收尾语义。
 * - 正常完成补 [DONE]；
 * - 已发 error 帧时不得再无条件补 [DONE] 伪装正常完成。
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { readRequestBody } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

type Chunk = { type: string; content?: string };
let script: Chunk[] = [];

const coreAPIStub = {
  chatManager: {
    canUseSession: async () => true,
    resumeStream: () =>
      (async function* () {
        for (const c of script) yield c;
      })(),
  },
};
const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
  coreAPIStub as never
);
afterAll(() => spy.mockRestore());

const { handleResumeChat } =
  await import('../../src/infrastructure/http/handlers/chat-handlers');

const ctx = {
  readRequestBody,
  broadcastEvent: () => {},
} as unknown as HandlerCtx;

function makeReq(body: string): http.IncomingMessage {
  return {
    url: '/',
    method: 'POST',
    headers: {},
    on(event: string, cb: (arg?: unknown) => void) {
      if (event === 'data') cb(Buffer.from(body));
      if (event === 'end') queueMicrotask(() => cb());
      return this;
    },
  } as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  body: () => string;
} {
  let body = '';
  const res = {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writeHead: () => {},
    write: (chunk: string) => {
      body += chunk;
      return true;
    },
    end: (chunk?: string) => {
      if (chunk) body += chunk;
      (res as { writableEnded: boolean }).writableEnded = true;
    },
    on: () => undefined,
    once: () => undefined,
    socket: null,
  } as unknown as http.ServerResponse;
  return { res, body: () => body };
}

describe('handleResumeChat SSE 收尾（P2）', () => {
  test('正常结束 ⇒ 输出内容帧并补 [DONE]', async () => {
    script = [{ type: 'text', content: 'ok' }];
    const { res, body } = makeRes();
    await handleResumeChat(
      ctx,
      makeReq(JSON.stringify({ session_id: 's-ok', checkpoint_id: 'cp-1' })),
      res
    );
    expect(body()).toContain('"content":"ok"');
    expect(body()).toContain('data: [DONE]');
  });

  test('error 帧收尾 ⇒ 不补 [DONE]', async () => {
    script = [{ type: 'error', content: 'boom' }];
    const { res, body } = makeRes();
    await handleResumeChat(
      ctx,
      makeReq(JSON.stringify({ session_id: 's-err', checkpoint_id: 'cp-1' })),
      res
    );
    expect(body()).toContain('"content":"boom"');
    expect(body()).not.toContain('data: [DONE]');
  });
});
