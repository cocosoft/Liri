/**
 * Issue #644：handleSearchKnowledge body.tags 非数组输入应安全归一化。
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
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleSearchKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home = '';
const routes = [
  {
    title: 'T1',
    snippet: 's1',
    category: '根目录',
    score: 0.9,
    matchType: 'keyword',
    docPath: 'root.md',
    tags: ['t1'],
    isKnowledgeDoc: true,
  },
  {
    title: 'T2',
    snippet: 's2',
    category: 'default',
    score: 0.9,
    matchType: 'keyword',
    docPath: 'default/b.md',
    tags: ['t2'],
    isKnowledgeDoc: true,
  },
];

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      searchKnowledgeRoutes: async (
        _query: string,
        opts: { maxResults?: number }
      ) => routes.slice(0, opts.maxResults ?? 20),
      parseKnowledgeFrontmatter: async () => ({}),
    }) as never
);

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'kb-search-body-tags-'));
});

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(body: unknown): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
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
    payload: () => payload,
    status: () => status,
  };
}

describe('搜索 body.tags 类型归一化', () => {
  it('字符串 tags 按逗号解析，非法类型不 500', async () => {
    const str = makeExchange({ query: 'x', tags: 't1' });
    await handleSearchKnowledge(str.req, str.resObj);
    expect(str.status()).toBe(200);
    expect(
      (JSON.parse(str.payload()) as Array<{ docPath: string }>).map(
        (r) => r.docPath
      )
    ).toEqual(['root.md']);

    const num = makeExchange({ query: 'x', tags: 123 });
    await handleSearchKnowledge(num.req, num.resObj);
    expect(num.status()).toBe(200);
    expect(
      (JSON.parse(num.payload()) as Array<{ docPath: string }>).length
    ).toBe(2);
  });
});
