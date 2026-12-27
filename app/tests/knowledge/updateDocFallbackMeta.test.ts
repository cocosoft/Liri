/**
 * Issue #572：handleUpdateKnowledgeDoc 无 frontmatter 兜底分支应保留 category/tags。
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
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { handleUpdateKnowledgeDoc } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      rebuildKnowledgeDigest: async () => {},
      parseKnowledgeFrontmatter: async () => ({}),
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

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-update-fallback-meta-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'root.md'),
    '# Root\nold body',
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
  (req as unknown as { url: string }).url = '/v1/knowledge/docs';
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

describe('handleUpdateKnowledgeDoc 无 frontmatter 元数据', () => {
  it('兜底分支写入 category 与 tags', async () => {
    const { req, resObj, status } = makeExchange({
      docPath: 'root.md',
      title: 'Root',
      content: '# Root\nnew body',
      category: 'C',
      tags: ['a', 'b'],
    });
    await handleUpdateKnowledgeDoc(req, resObj);
    expect(status()).toBe(200);

    const fm = parseKnowledgeFrontmatter(
      readFileSync(join(home, 'knowledge', 'root.md'), 'utf-8')
    ).frontmatter;
    expect(fm.title).toBe('Root');
    expect(fm.category).toBe('C');
    expect(fm.tags).toContain('a');
    expect(fm.tags).toContain('b');
  });
});
