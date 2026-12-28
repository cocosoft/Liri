/**
 * 流式翻译响应头后异常发送 SSE error 帧回归（Issue #1767）
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { translationService } from '../../src/ai/translation/TranslationService';
import { handleTranslateStream } from '../../src/ai/api/TranslateAPI';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function createJsonReq(payload: unknown): http.IncomingMessage {
  const text = JSON.stringify(payload);
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/translate/stream',
    headers: { 'content-type': 'application/json' },
    on: (event: string, cb: (arg?: unknown) => void) => {
      (handlers[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const h of handlers['data'] ?? []) h(Buffer.from(text));
          for (const h of handlers['end'] ?? []) h();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: string };
} {
  const out = { status: 0, body: '', headersSent: false };
  const res = {
    get headersSent() {
      return out.headersSent;
    },
    get writableEnded() {
      return false;
    },
    writeHead: (code: number) => {
      out.status = code;
      out.headersSent = true;
    },
    write: (chunk: string) => {
      out.body += chunk;
      return true;
    },
    end: (chunk?: string) => {
      if (chunk) out.body += chunk;
      out.headersSent = true;
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => ({ status: out.status, body: out.body }) };
}

describe('handleTranslateStream 响应头后异常', () => {
  it('token 后抛错仍输出 SSE error 帧并包含原始原因', async () => {
    const initSpy = spyOn(translationService, 'initialize').mockResolvedValue(
      undefined
    );
    const streamSpy = spyOn(
      translationService,
      'translateStream'
    ).mockImplementation(async function* () {
      yield { type: 'token', token: 'hello' };
      throw new Error('history insert failed');
    } as never);
    restoreFns.push(
      () => initSpy.mockRestore(),
      () => streamSpy.mockRestore()
    );

    const { res, read } = createRes();
    await handleTranslateStream(
      createJsonReq({ text: 'hello', targetLang: 'zh' }),
      res,
      null
    );

    const body = read().body;
    expect(body).toContain('"type":"token"');
    expect(body).toContain('"type":"error"');
    expect(body).toContain('history insert failed');
  });
});
