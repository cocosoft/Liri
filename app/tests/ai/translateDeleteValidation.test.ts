/**
 * 翻译历史批量删除 ids 元素校验回归（Issue #1547）
 */
import { describe, it, expect, afterEach, spyOn } from 'bun:test';
import type http from 'http';
import { TranslateHistoryStore } from '../../src/ai/translation/TranslateHistoryStore';
import { handleTranslateDelete } from '../../src/ai/api/TranslateAPI';

const restoreFns: Array<() => void> = [];

afterEach(() => {
  while (restoreFns.length) restoreFns.pop()!();
});

function createJsonReq(payload: unknown): http.IncomingMessage {
  const text = JSON.stringify(payload);
  const handlers: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/translate/history/delete',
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
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return { res, read: () => out };
}

describe('handleTranslateDelete ids 校验', () => {
  it('非法 ids 数组元素返回 400 且不调用 deleteByIds', async () => {
    let deleteCalls = 0;
    const getSpy = spyOn(TranslateHistoryStore, 'getInstance').mockReturnValue({
      initialize: async () => {},
      deleteByIds: async () => {
        deleteCalls++;
        return 1;
      },
    } as never);
    restoreFns.push(() => getSpy.mockRestore());

    const invalidBodies = [
      { ids: [''] },
      { ids: [123] },
      { ids: [{}] },
      { ids: ['ok', null] },
    ];
    for (const body of invalidBodies) {
      const { res, read } = createRes();
      await handleTranslateDelete(createJsonReq(body), res, null);
      expect(read().status).toBe(400);
    }
    expect(deleteCalls).toBe(0);
  });
});
