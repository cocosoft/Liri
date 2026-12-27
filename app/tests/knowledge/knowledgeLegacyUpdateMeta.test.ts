/**
 * Issue #194：旧版 PUT /v1/knowledge/:id 更新文档不得丢失 frontmatter 元数据。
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
import { handleUpdateKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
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
  home = mkdtempSync(join(tmpdir(), 'kb-legacy-update-'));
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
  (req as unknown as { url: string }).url = '/v1/knowledge/default/legacy.md';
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

describe('handleUpdateKnowledge 保留 frontmatter 元数据', () => {
  it('更新已有文档的标题/正文后保留 category/tags/source', async () => {
    const filePath = join(home, 'knowledge', 'default', 'legacy.md');
    writeFileSync(
      filePath,
      [
        '---',
        'title: "旧标题"',
        'category: "配置"',
        'tags: ["a", "b"]',
        'source: "upload"',
        '---',
        '',
        '旧正文',
        '',
      ].join('\n'),
      'utf-8'
    );
    const { req, resObj, status } = makeExchange({
      title: '新标题',
      content: '新正文',
    });
    await handleUpdateKnowledge(req, resObj, 'default/legacy.md');

    expect(status()).toBe(200);
    const doc = readFileSync(filePath, 'utf-8');
    const parsed = parseKnowledgeFrontmatter(doc);
    expect(parsed.frontmatter.title).toBe('新标题');
    expect(parsed.frontmatter.category).toBe('配置');
    expect(parsed.frontmatter.tags).toBe('a, b');
    expect(parsed.frontmatter.source).toBe('upload');
    expect(parsed.body).toContain('新正文');
  });

  it('无既有 frontmatter 时仍写入 title/updated_at 与正文', async () => {
    const filePath = join(home, 'knowledge', 'default', 'fresh.md');
    writeFileSync(filePath, 'old bare content', 'utf-8');
    const { req, resObj, status } = makeExchange({
      title: '新文档',
      content: '正文',
    });
    await handleUpdateKnowledge(req, resObj, 'default/fresh.md');

    expect(status()).toBe(200);
    const parsed = parseKnowledgeFrontmatter(readFileSync(filePath, 'utf-8'));
    expect(parsed.frontmatter.title).toBe('新文档');
    expect(parsed.body).toContain('正文');
  });
});
