/**
 * Issue #350：base 删除/克隆成功后需清理文档索引缓存。
 */
import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleDeleteKnowledgeBase,
  handleCloneKnowledgeBase,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let failOps = false;
let clearCalls = 0;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      deleteKnowledgeBase: async () => {
        if (failOps) throw new Error('知识库不存在');
      },
      cloneKnowledgeBase: async (_source: string, target: string) => {
        if (failOps) throw new Error('目标知识库已存在');
        return { name: target, label: target, enabled: true, docCount: 0 };
      },
    }) as never
);
const clearSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {
  clearCalls++;
});

afterAll(() => {
  opsSpy.mockRestore();
  clearSpy.mockRestore();
});

beforeEach(() => {
  failOps = false;
  clearCalls = 0;
});

function makeExchange(
  body: unknown | undefined,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  const raw = body === undefined ? undefined : JSON.stringify(body);
  (req as unknown as { headers: Record<string, string> }).headers = raw
    ? { 'content-length': String(Buffer.byteLength(raw)) }
    : {};
  (req as unknown as { url: string }).url = url;
  let status = 0;
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: () => resObj,
  } as unknown as http.ServerResponse;
  if (raw) req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('base 删除/克隆缓存失效', () => {
  it('delete 成功清缓存，失败不清', async () => {
    const ok = makeExchange(undefined, '/v1/knowledge/bases/default');
    await handleDeleteKnowledgeBase(ok.req, ok.resObj, 'default');
    expect(ok.status()).toBe(200);
    expect(clearCalls).toBe(1);

    failOps = true;
    const bad = makeExchange(undefined, '/v1/knowledge/bases/missing');
    await handleDeleteKnowledgeBase(bad.req, bad.resObj, 'missing');
    expect(bad.status()).toBe(404);
    expect(clearCalls).toBe(1);
  });

  it('clone 成功清缓存，失败不清', async () => {
    const ok = makeExchange(
      { target: 'copy' },
      '/v1/knowledge/bases/default/clone'
    );
    await handleCloneKnowledgeBase(ok.req, ok.resObj, 'default');
    expect(ok.status()).toBe(200);
    expect(clearCalls).toBe(1);

    failOps = true;
    const bad = makeExchange(
      { target: 'dup' },
      '/v1/knowledge/bases/default/clone'
    );
    await handleCloneKnowledgeBase(bad.req, bad.resObj, 'default');
    expect(bad.status()).toBe(409);
    expect(clearCalls).toBe(1);
  });
});
