/**
 * Issue #171：更新文档与批量打标签需正确解析 CRLF frontmatter。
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
import {
  parseKnowledgeFrontmatter,
  parseTags,
} from '@openliri/knowledge/frontmatter';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleUpdateKnowledgeDoc,
  handleBatchTagKnowledge,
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
      rebuildKnowledgeDigest: async () => {},
      parseKnowledgeTags: async (value: string) => parseTags(value),
      parseKnowledgeFrontmatter: async (content: string) =>
        parseKnowledgeFrontmatter(content).frontmatter,
    }) as never
);
const clearCacheSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {});

afterAll(() => {
  opsSpy.mockRestore();
  clearCacheSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-update-crlf-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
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

const crlfDoc = [
  '---',
  'title: "旧标题"',
  'category: "cat"',
  'tags: ["old"]',
  'source: "upload"',
  '---',
  '',
  '旧正文',
  '',
].join('\r\n');

describe('知识文档更新/批量标签 CRLF frontmatter', () => {
  it('更新标题后保留 CRLF 文档原有 category/tags/source', async () => {
    const filePath = join(home, 'knowledge', 'default', 'crlf.md');
    writeFileSync(filePath, crlfDoc, 'utf-8');
    const { req, resObj, payload, status } = makeExchange(
      {
        docPath: 'default/crlf.md',
        content: '新正文',
        title: '新标题',
      },
      '/v1/knowledge/docs'
    );

    await handleUpdateKnowledgeDoc(req, resObj);
    if (status() !== 200) throw new Error(payload());

    const fm = parseKnowledgeFrontmatter(
      readFileSync(filePath, 'utf-8')
    ).frontmatter;
    expect(fm.title).toBe('新标题');
    expect(fm.category).toBe('cat');
    expect(fm.tags).toBe('old');
    expect(fm.source).toBe('upload');
  });

  it('批量打标签可写入 CRLF 文档', async () => {
    const filePath = join(home, 'knowledge', 'default', 'tag.md');
    writeFileSync(filePath, crlfDoc, 'utf-8');
    const { req, resObj, payload, status } = makeExchange(
      { ids: ['default/tag.md'], tags: ['newtag'] },
      '/v1/knowledge/batch-tag'
    );

    await handleBatchTagKnowledge(req, resObj);
    if (status() !== 200) throw new Error(payload());

    const fm = parseKnowledgeFrontmatter(
      readFileSync(filePath, 'utf-8')
    ).frontmatter;
    expect(fm.tags).toContain('old');
    expect(fm.tags).toContain('newtag');
  });
});
