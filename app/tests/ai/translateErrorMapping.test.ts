/**
 * 翻译非流式错误码 HTTP 映射回归（issue #2239）。
 */
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import type http from 'http';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { translationService } from '../../src/ai/translation/TranslationService';
import {
  handleTranslate,
  handleTranslateAlternatives,
} from '../../src/ai/api/TranslateAPI';

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

function createReq(payload: unknown): http.IncomingMessage {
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
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    write: () => true,
    end: (chunk?: string) => {
      if (chunk) out.body += chunk;
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: JSON.parse(out.body) as Record<string, unknown>,
    }),
  };
}

function appError(message: string, code: string): AppError {
  return new AppError(
    message,
    ErrorCategory.EXECUTION,
    ErrorSeverity.HIGH,
    code
  );
}

describe('TranslateAPI 错误映射（issue #2239）', () => {
  it('预算/无模型/Provider 错误映射 429/503/502 并返回 code', async () => {
    const initSpy = spyOn(translationService, 'initialize').mockResolvedValue(
      undefined as never
    );
    restores.push(() => initSpy.mockRestore());
    const translateSpy = spyOn(translationService, 'translate');
    restores.push(() => translateSpy.mockRestore());

    for (const [code, status] of [
      ['DAILY_BUDGET_EXCEEDED', 429],
      ['TRANSLATION_NO_MODEL', 503],
      ['TRANSLATION_NO_PROVIDER', 503],
      ['TRANSLATION_PROVIDER_ERROR', 502],
      ['TRANSLATION_REFUSED', 502],
    ] as const) {
      translateSpy.mockImplementation(async () => {
        throw appError('boom', code);
      });
      const { res, read } = createRes();
      await handleTranslate(
        createReq({ text: 'hello', targetLang: 'zh' }),
        res,
        null
      );
      expect(read().status).toBe(status);
      expect((read().body['error'] as Record<string, unknown>)['code']).toBe(
        code
      );
    }
  });

  it('alternatives 同样映射预算与无模型错误', async () => {
    const initSpy = spyOn(translationService, 'initialize').mockResolvedValue(
      undefined as never
    );
    const altSpy = spyOn(translationService, 'getAlternatives');
    restores.push(() => initSpy.mockRestore());
    restores.push(() => altSpy.mockRestore());
    altSpy.mockImplementation(async () => {
      throw appError('budget', 'DAILY_BUDGET_EXCEEDED');
    });
    const { res, read } = createRes();
    await handleTranslateAlternatives(
      createReq({ word: 'hello', targetLang: 'zh' }),
      res,
      null
    );
    expect(read().status).toBe(429);
    expect((read().body['error'] as Record<string, unknown>)['code']).toBe(
      'DAILY_BUDGET_EXCEEDED'
    );
  });
});
