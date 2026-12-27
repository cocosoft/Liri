/**
 * Issue #1039：base clone/duplicate 处理器请求体校验。
 */
import { afterAll, afterEach, describe, expect, it, spyOn } from 'bun:test';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleCloneKnowledgeBase,
  handleDuplicateKnowledgeBase,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let cloneCalls = 0;
let duplicateCalls = 0;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      cloneKnowledgeBase: async () => {
        cloneCalls++;
        return { name: 'copy' };
      },
      duplicateKnowledgeBaseConfig: async () => {
        duplicateCalls++;
        return { name: 'copy' };
      },
    }) as never
);
const clearSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {});

afterAll(() => {
  opsSpy.mockRestore();
  clearSpy.mockRestore();
});

afterEach(() => {
  cloneCalls = 0;
  duplicateCalls = 0;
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

describe('base clone/duplicate 请求体校验', () => {
  it('非法 body/字段返回 400 不调用端口；合法请求成功', async () => {
    for (const raw of ['null', '[]', 'not-json', '{"target":123}']) {
      const clone = makeExchange(raw, '/v1/knowledge/bases/notes/clone');
      await handleCloneKnowledgeBase(clone.req, clone.resObj, 'notes');
      expect(clone.status()).toBe(400);

      const dup = makeExchange(raw, '/v1/knowledge/bases/notes/duplicate');
      await handleDuplicateKnowledgeBase(dup.req, dup.resObj, 'notes');
      expect(dup.status()).toBe(400);
    }
    expect(cloneCalls).toBe(0);
    expect(duplicateCalls).toBe(0);

    const okClone = makeExchange(
      JSON.stringify({ target: 'copy' }),
      '/v1/knowledge/bases/notes/clone'
    );
    await handleCloneKnowledgeBase(okClone.req, okClone.resObj, 'notes');
    expect(okClone.status()).toBe(200);
    expect(cloneCalls).toBe(1);

    const okDup = makeExchange(
      JSON.stringify({ target: 'copy' }),
      '/v1/knowledge/bases/notes/duplicate'
    );
    await handleDuplicateKnowledgeBase(okDup.req, okDup.resObj, 'notes');
    expect(okDup.status()).toBe(200);
    expect(duplicateCalls).toBe(1);
  });
});
