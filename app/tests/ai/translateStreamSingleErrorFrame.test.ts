/**
 * translateStream 错误只发送单个 SSE error 帧回归（issue #2498）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { translationService } from '../../src/ai/translation/TranslationService';
import { ModelRouter } from '../../src/ai/modelRouter';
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

function createRes() {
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
  return { res, read: () => out };
}

describe('translateStream 单一 error 帧（issue #2498）', () => {
  it('无模型配置错误只输出一条 SSE error 事件', async () => {
    const initSpy = spyOn(translationService, 'initialize').mockResolvedValue(
      undefined
    );
    const modelSpy = spyOn(ModelRouter.prototype, 'resolve').mockReturnValue(
      '' as never
    );
    restoreFns.push(
      () => initSpy.mockRestore(),
      () => modelSpy.mockRestore()
    );

    const { res, read } = createRes();
    await handleTranslateStream(
      createJsonReq({ text: 'hello', targetLang: 'zh' }),
      res,
      null
    );

    const body = read().body;
    expect((body.match(/"type":"error"/g) ?? []).length).toBe(1);
    expect(body).toContain('未配置翻译模型');
  });
});
