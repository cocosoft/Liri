/**
 * Issue #909：handleUpdateKnowledgeConfig 非法 JSON 返回 400 而非 500。
 */
import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleUpdateKnowledgeConfig } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

let calls: unknown[] = [];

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

afterEach(() => {
  calls = [];
});

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/config';
  let status = 0;
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: () => resObj,
  } as unknown as http.ServerResponse;
  req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('配置更新非法 JSON', () => {
  it('非法 JSON 返回 400 不调用更新；合法对象正常', async () => {
    for (const raw of ['not-json', 'null', '[]']) {
      const ex = makeExchange(raw);
      await handleUpdateKnowledgeConfig(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    expect(calls).toHaveLength(0);

    const ok = makeExchange(JSON.stringify({ ocrEnabled: true }));
    await handleUpdateKnowledgeConfig(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(calls).toEqual([{ ocrEnabled: true }]);
  });
});
