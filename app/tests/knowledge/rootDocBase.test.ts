/**
 * Issue #268：列表/详情接口对根目录文档返回 base='根目录'。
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
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleListKnowledge,
  handleGetKnowledgeDoc,
} from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      parseKnowledgeFrontmatter: async (content: string) => ({
        ...parseKnowledgeFrontmatter(content).frontmatter,
        tags: [],
      }),
    }) as never
);
const indexSpy = spyOn(
  CoreAPIImpl.prototype,
  'buildKnowledgeDocsIndex'
).mockImplementation(
  async () =>
    [
      {
        relativePath: 'root.md',
        title: 'Root',
        content: '---\ntitle: Root\n---\n\n# Root',
        category: '根目录',
        tags: [],
        fileName: 'root.md',
        source: join(home, 'knowledge'),
      },
      {
        relativePath: 'default/a.md',
        title: 'A',
        content: '---\ntitle: A\n---\n\n# A',
        category: 'default',
        tags: [],
        fileName: 'a.md',
        source: join(home, 'knowledge'),
      },
    ] as never
);

afterAll(() => {
  opsSpy.mockRestore();
  indexSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-root-base-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  const rootDoc = '---\ntitle: Root\n---\n\n# Root';
  writeFileSync(join(home, 'knowledge', 'root.md'), rootDoc, 'utf-8');
  writeFileSync(
    join(home, 'knowledge', 'default', 'a.md'),
    '---\ntitle: A\n---\n\n# A',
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

describe('根目录文档 base 语义', () => {
  it('list 返回根目录文档 base=根目录，目录文档 base=首段', async () => {
    const { req, resObj, payload, status } = makeExchange('/v1/knowledge');
    await handleListKnowledge(req, resObj);
    if (status() !== 200) throw new Error(payload());
    const body = JSON.parse(payload()) as {
      items: Array<{ docPath: string; base: string }>;
    };
    const root = body.items.find((i) => i.docPath === 'root.md');
    const nested = body.items.find((i) => i.docPath === 'default/a.md');
    expect(root?.base).toBe('根目录');
    expect(nested?.base).toBe('default');
  });

  it('get 详情返回根目录文档 base=根目录', async () => {
    const { req, resObj, payload, status } = makeExchange(
      '/v1/knowledge/doc?docPath=root.md'
    );
    await handleGetKnowledgeDoc(req, resObj);
    if (status() !== 200) throw new Error(payload());
    const body = JSON.parse(payload()) as { base: string };
    expect(body.base).toBe('根目录');
  });
});
