/**
 * Issue #844：FAQ HTTP 处理器非法/非对象 JSON body 返回 400 而非 500。
 */
import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleBatchDeleteFAQ,
  handleCreateFAQ,
} from '../../src/infrastructure/http/handlers/faq-handlers';

let portCalls = 0;
const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(async () => {
  portCalls++;
  return {
    createFaqEntry: async (params: { question: string; answer: string }) => ({
      id: 'faq_x',
      ...params,
    }),
  } as never;
});

afterAll(() => {
  opsSpy.mockRestore();
});

afterEach(() => {
  portCalls = 0;
});

function makeExchange(
  body: string,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(body)),
  };
  (req as unknown as { url: string }).url = url;
  let status = 0;
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: () => resObj,
  } as unknown as http.ServerResponse;
  req.push(body);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('FAQ 请求体校验', () => {
  it('null/数组/非法 JSON 返回 400 且不调用端口', async () => {
    for (const raw of ['null', '[]', 'not-json']) {
      const ex = makeExchange(raw, '/v1/knowledge/default/faq/batch-delete');
      await handleBatchDeleteFAQ(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    const badCreate = makeExchange('null', '/v1/knowledge/default/faq');
    await handleCreateFAQ(badCreate.req, badCreate.resObj);
    expect(badCreate.status()).toBe(400);
    expect(portCalls).toBe(0);

    const ok = makeExchange(
      JSON.stringify({ question: 'q', answer: 'a' }),
      '/v1/knowledge/default/faq'
    );
    await handleCreateFAQ(ok.req, ok.resObj);
    expect(ok.status()).toBe(201);
    expect(portCalls).toBe(1);
  });
});
