/**
 * Issue #723：handleSearchKnowledge 对 query 非字符串/空白/JSON null 的边界校验。
 */
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  spyOn,
} from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleSearchKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let calls = 0;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      searchKnowledgeRoutes: async (query: unknown) => {
        calls++;
        if (typeof query !== 'string') throw new Error('query must be string');
        return [];
      },
      parseKnowledgeFrontmatter: async () => ({}),
    }) as never
);

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-search-query-'));
  setUserDataDirOverride(home);
  calls = 0;
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(body: unknown): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
  payload: () => string;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/search';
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
  req.push(raw);
  req.push(null);
  return {
    req,
    resObj,
    status: () => status,
    payload: () => payload,
  };
}

describe('搜索 query 边界校验', () => {
  it('非字符串/空白/null body 返回 200 空数组且不调用检索层', async () => {
    for (const body of [{ query: 123 }, { query: '   ' }, null]) {
      const ex = makeExchange(body);
      await handleSearchKnowledge(ex.req, ex.resObj);
      expect(ex.status()).toBe(200);
      expect(JSON.parse(ex.payload())).toEqual([]);
    }
    expect(calls).toBe(0);

    const ok = makeExchange({ query: 'ok' });
    await handleSearchKnowledge(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(calls).toBe(1);
  });
});
