/**
 * Issue #483：PUT /v1/knowledge/config 非对象请求体应返回 400。
 */
import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleUpdateKnowledgeConfig } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

const calls: unknown[] = [];

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      updateKnowledgeConfig: async (partial: unknown) => {
        calls.push(partial);
        return partial;
      },
    }) as never
);

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  calls.length = 0;
});

function makeExchange(body: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(body)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/config';
  let status = 0;
  let payload = '';
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: (chunk?: string) => {
      payload = chunk ?? '';
      return resObj;
    },
  } as unknown as http.ServerResponse;
  req.push(body);
  req.push(null);
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

describe('配置更新请求体校验', () => {
  it('非对象 body 返回 400 且不调用更新，合法对象透传', async () => {
    for (const body of ['null', '[]', '"str"']) {
      const { req, resObj, status } = makeExchange(body);
      await handleUpdateKnowledgeConfig(req, resObj);
      expect(status()).toBe(400);
    }
    expect(calls).toHaveLength(0);

    const ok = makeExchange(JSON.stringify({ ocrEnabled: true }));
    await handleUpdateKnowledgeConfig(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ ocrEnabled: true });
  });
});
