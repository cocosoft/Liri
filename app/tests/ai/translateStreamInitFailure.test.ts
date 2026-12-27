/**
 * handleTranslateStream 初始化失败语义回归（Issue #1544）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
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
  return {
    res,
    read: () => ({ status: out.status, body: out.body }),
  };
}

describe('handleTranslateStream 初始化失败', () => {
  it('initialize 失败时返回 500 JSON 而不是 200 空 SSE', async () => {
    const initSpy = spyOn(translationService, 'initialize').mockRejectedValue(
      new Error('init fail')
    );
    restoreFns.push(() => initSpy.mockRestore());

    const { res, read } = createRes();
    await handleTranslateStream(
      createJsonReq({ text: 'hello', targetLang: 'zh' }),
      res,
      null
    );

    expect(read().status).toBe(500);
    expect(read().body).toContain('init fail');
  });
});
