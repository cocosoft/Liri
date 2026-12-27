/**
 * Issue #418：知识库列表接口支持 tags 查询过滤。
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleListKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const docs = [
  {
    relativePath: 'a.md',
    title: 'A',
    content: '# A\nt1 body',
    category: '根目录',
    tags: ['t1'],
    fileName: 'a.md',
    source: '',
  },
  {
    relativePath: 'default/b.md',
    title: 'B',
    content: '# B\nt2 body',
    category: 'default',
    tags: ['T2'],
    fileName: 'b.md',
    source: '',
  },
];

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      parseKnowledgeFrontmatter: async (content: string) => {
        const tags = content.includes('t1 body') ? ['t1'] : ['T2'];
        return {
          title: content.includes('t1 body') ? 'A' : 'B',
          category: content.includes('t1 body') ? '根目录' : 'default',
          tags,
          source: 'manual',
          body: content,
        };
      },
    }) as never
);
const docsSpy = spyOn(
  CoreAPIImpl.prototype,
  'buildKnowledgeDocsIndex'
).mockImplementation(async () => docs as never);

afterAll(() => {
  opsSpy.mockRestore();
  docsSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-list-tags-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(join(home, 'knowledge', 'a.md'), '# A\nt1 body', 'utf-8');
  writeFileSync(
    join(home, 'knowledge', 'default', 'b.md'),
    '# B\nt2 body',
    'utf-8'
  );
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(url: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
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
  req.push(null);
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

async function listWithQuery(query: string): Promise<{
  items: Array<{ docPath: string }>;
  total: number;
}> {
  const { req, resObj, payload, status } = makeExchange(
    `/v1/knowledge${query}`
  );
  await handleListKnowledge(req, resObj);
  expect(status()).toBe(200);
  return JSON.parse(payload()) as {
    items: Array<{ docPath: string }>;
    total: number;
  };
}

describe('知识库列表 tags 过滤', () => {
  it('按 tags 任一命中过滤（大小写不敏感）且缺省全部', async () => {
    const t2 = await listWithQuery('?tags=t2');
    expect(t2.items.map((i) => i.docPath)).toEqual(['default/b.md']);
    expect(t2.total).toBe(1);

    const both = await listWithQuery('?tags=t1,t2');
    expect(both.items.map((i) => i.docPath).sort()).toEqual([
      'a.md',
      'default/b.md',
    ]);
    expect(both.total).toBe(2);

    const all = await listWithQuery('');
    expect(all.items.map((i) => i.docPath).sort()).toEqual([
      'a.md',
      'default/b.md',
    ]);
    expect(all.total).toBe(2);
  });
});
