/**
 * Issue #123：知识搜索接口的 base/tags 过滤在候选截断之后执行会丢命中。
 */
import { afterAll, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleSearchKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

const searchCalls: Array<{ maxResults?: number }> = [];
let routes: Array<Record<string, unknown>> = [];
let home = '';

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
      ) => {
        searchCalls.push(opts);
        return routes.slice(0, opts.maxResults ?? 20);
      },
      parseKnowledgeFrontmatter: async () => ({}),
    }) as never
);

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  searchCalls.length = 0;
  home = mkdtempSync(join(tmpdir(), 'kb-search-filter-'));
  routes = Array.from({ length: 25 }, (_, i) => {
    const inTarget = i >= 20;
    return {
      title: `Doc ${i}`,
      snippet: `snippet ${i}`,
      category: '测试',
      score: 0.9,
      matchType: 'keyword',
      docPath: inTarget ? `default/doc-${i}.md` : `other/doc-${i}.md`,
      tags: inTarget ? ['special'] : [],
      isKnowledgeDoc: true,
    };
  });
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

describe('handleSearchKnowledge base/tags 过滤前拉取候选', () => {
  it('base 过滤时前 20 条不命中也能返回后面的库内命中', async () => {
    const { req, resObj, payload, status } = makeExchange(
      { query: 'hello' },
      '/v1/knowledge/search?base=default'
    );
    await handleSearchKnowledge(req, resObj);

    expect(status()).toBe(200);
    const data = JSON.parse(payload()) as Array<{ docPath: string }>;
    expect(data.length).toBe(5);
    expect(data.every((r) => r.docPath.startsWith('default/'))).toBe(true);
    expect(searchCalls[0]?.maxResults).toBeGreaterThan(20);
  });

  it('tags 过滤时前 20 条不命中也能返回后面的标签命中', async () => {
    const { req, resObj, payload, status } = makeExchange(
      { query: 'hello', tags: ['special'] },
      '/v1/knowledge/search'
    );
    await handleSearchKnowledge(req, resObj);

    expect(status()).toBe(200);
    const data = JSON.parse(payload()) as Array<{ docPath: string }>;
    expect(data.length).toBe(5);
    expect(data.every((r) => r.docPath.startsWith('default/'))).toBe(true);
    expect(searchCalls[0]?.maxResults).toBeGreaterThan(20);
  });
});
