/**
 * Issue #892：知识库 base HTTP 处理器请求体校验。
 */
import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleCreateKnowledgeBase,
  handleUpdateKnowledgeBase,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let calls = 0;
const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      createKnowledgeBase: async (name: string, label: string) => {
        calls++;
        return { name, label };
      },
      updateKnowledgeBase: async (
        name: string,
        updates: Record<string, unknown>
      ) => {
        calls++;
        return { name, ...updates };
      },
    }) as never
);

afterAll(() => {
  opsSpy.mockRestore();
});

afterEach(() => {
  calls = 0;
});

function makeExchange(
  raw: string,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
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
  req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('base 处理器请求体校验', () => {
  it('非法 body/字段返回 400 且不调用端口；合法请求正常', async () => {
    for (const raw of ['null', '[]', 'not-json']) {
      const create = makeExchange(raw, '/v1/knowledge/bases');
      await handleCreateKnowledgeBase(create.req, create.resObj);
      expect(create.status()).toBe(400);

      const update = makeExchange(raw, '/v1/knowledge/bases/notes');
      await handleUpdateKnowledgeBase(update.req, update.resObj, 'notes');
      expect(update.status()).toBe(400);
    }
    for (const body of [
      { name: 123, label: 'L' },
      { name: 'n', label: 123 },
    ]) {
      const ex = makeExchange(JSON.stringify(body), '/v1/knowledge/bases');
      await handleCreateKnowledgeBase(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    const badUpdate = makeExchange(
      JSON.stringify({ enabled: 'yes' }),
      '/v1/knowledge/bases/notes'
    );
    await handleUpdateKnowledgeBase(badUpdate.req, badUpdate.resObj, 'notes');
    expect(badUpdate.status()).toBe(400);
    expect(calls).toBe(0);

    const okCreate = makeExchange(
      JSON.stringify({ name: 'notes', label: 'Notes' }),
      '/v1/knowledge/bases'
    );
    await handleCreateKnowledgeBase(okCreate.req, okCreate.resObj);
    expect(okCreate.status()).toBe(200);

    const okUpdate = makeExchange(
      JSON.stringify({ label: 'New' }),
      '/v1/knowledge/bases/notes'
    );
    await handleUpdateKnowledgeBase(okUpdate.req, okUpdate.resObj, 'notes');
    expect(okUpdate.status()).toBe(200);
    expect(calls).toBe(2);
  });
});
