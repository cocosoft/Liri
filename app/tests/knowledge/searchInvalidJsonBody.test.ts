/**
 * Issue #1072：handleSearchKnowledge 非法 JSON 请求体安全降级为空结果。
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
      searchKnowledgeRoutes: async () => {
        calls++;
        return [];
      },
    }) as never
);

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-search-invalid-json-'));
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

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
  payload: () => string;
} {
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
  return { req, resObj, status: () => status, payload: () => payload };
}

describe('搜索非法 JSON 请求体', () => {
  it('非法 JSON/null/数组返回 200 [] 不调用端口；合法查询正常', async () => {
    for (const raw of ['not-json', 'null', '[]']) {
      const ex = makeExchange(raw);
      await handleSearchKnowledge(ex.req, ex.resObj);
      expect(ex.status()).toBe(200);
      expect(JSON.parse(ex.payload())).toEqual([]);
    }
    expect(calls).toBe(0);

    const ok = makeExchange(JSON.stringify({ query: 'hello' }));
    await handleSearchKnowledge(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(calls).toBe(1);
  });
});
