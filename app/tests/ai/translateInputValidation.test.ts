/**
 * 翻译接口语言参数校验回归（Issue #1554）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { translationService } from '../../src/ai/translation/TranslationService';
import {
  handleTranslate,
  handleTranslateAlternatives,
  handleTranslateStream,
} from '../../src/ai/api/TranslateAPI';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function createJsonReq(payload: unknown): http.IncomingMessage {
  const text = JSON.stringify(payload);
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/translate',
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
  read: () => { status: number; body: string; headersSent: boolean };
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
  return { res, read: () => out };
}

describe('翻译接口语言参数校验', () => {
  it('handleTranslate 拒绝空白 targetLang 与非字符串 sourceLang', async () => {
    const initSpy = spyOn(translationService, 'initialize').mockResolvedValue(
      undefined as never
    );
    const translateSpy = spyOn(
      translationService,
      'translate'
    ).mockResolvedValue({} as never);
    restoreFns.push(() => initSpy.mockRestore());
    restoreFns.push(() => translateSpy.mockRestore());

    for (const body of [
      { text: 'hello', targetLang: '   ' },
      { text: 'hello', targetLang: 'zh', sourceLang: 123 },
      { text: 'hello', targetLang: 123 },
    ]) {
      const { res, read } = createRes();
      await handleTranslate(createJsonReq(body), res, null);
      expect(read().status).toBe(400);
    }
    expect(translateSpy).not.toHaveBeenCalled();
  });

  it('handleTranslateAlternatives 拒绝空白 targetLang 与非字符串 sourceLang', async () => {
    const getSpy = spyOn(
      translationService,
      'getAlternatives'
    ).mockResolvedValue({} as never);
    restoreFns.push(() => getSpy.mockRestore());

    for (const body of [
      { word: 'hello', targetLang: '   ' },
      { word: 'hello', targetLang: 'zh', sourceLang: 123 },
    ]) {
      const { res, read } = createRes();
      await handleTranslateAlternatives(createJsonReq(body), res, null);
      expect(read().status).toBe(400);
    }
    expect(getSpy).not.toHaveBeenCalled();
  });

  it('handleTranslateStream 拒绝空白 targetLang 且不写 SSE 头', async () => {
    const { res, read } = createRes();
    await handleTranslateStream(
      createJsonReq({ text: 'hello', targetLang: '   ' }),
      res,
      null
    );
    expect(read().status).toBe(400);
    expect(read().body).not.toContain('text/event-stream');
  });
});
