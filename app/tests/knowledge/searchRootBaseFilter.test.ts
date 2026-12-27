/**
 * Issue #325：base=根目录 仅返回根目录文档。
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
    title: 'Root',
    snippet: 'root snippet',
    category: '根目录',
    score: 0.9,
    matchType: 'keyword',
    docPath: 'root.md',
    tags: [],
    isKnowledgeDoc: true,
  },
  {
    title: 'A',
    snippet: 'a snippet',
    category: 'default',
    score: 0.9,
    matchType: 'keyword',
    docPath: 'default/a.md',
    tags: [],
    isKnowledgeDoc: true,
  },
  {
    title: 'RA',
    snippet: 'ra snippet',
    category: 'root-dir',
    score: 0.9,
    matchType: 'keyword',
    docPath: 'root-dir/a.md',
    tags: [],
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
  home = mkdtempSync(join(tmpdir(), 'kb-search-root-base-'));
});

afterEach(() => {
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(
  body: unknown,
  url: string
): {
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
  (req as unknown as { url: string }).url = url;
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

describe('搜索 base=根目录 语义', () => {
  it('base=根目录 仅返回无目录层级文档；缺省 base 返回全部', async () => {
    const rootRes = makeExchange(
      { query: 'x' },
      `/v1/knowledge/search?base=${encodeURIComponent('根目录')}`
    );
    await handleSearchKnowledge(rootRes.req, rootRes.resObj);
    expect(rootRes.status()).toBe(200);
    const rootDocs = JSON.parse(rootRes.payload()) as Array<{
      docPath: string;
    }>;
    expect(rootDocs.map((r) => r.docPath)).toEqual(['root.md']);

    const allRes = makeExchange({ query: 'x' }, '/v1/knowledge/search');
    await handleSearchKnowledge(allRes.req, allRes.resObj);
    expect(allRes.status()).toBe(200);
    const allDocs = JSON.parse(allRes.payload()) as Array<{
      docPath: string;
    }>;
    expect(allDocs.map((r) => r.docPath).sort()).toEqual([
      'default/a.md',
      'root-dir/a.md',
      'root.md',
    ]);
  });
});
