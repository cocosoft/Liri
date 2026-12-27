/**
 * Issue #157：HTTP 保存/上传知识文档的 frontmatter 需安全转义特殊字符。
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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  handleSaveFromChat,
  handleKnowledgeUpload,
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
      clearKnowledgeDocsCache: async () => {},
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
  home = mkdtempSync(join(tmpdir(), 'kb-http-frontmatter-'));
  setUserDataDirOverride(home);
});

function makeExchange(
  body: unknown,
  url = '/v1/knowledge/save-from-chat'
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

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  if (home) {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // Windows 临时目录句柄释放滞后时交给系统清理
    }
  }
});

describe('知识库 HTTP frontmatter 转义', () => {
  it('save-from-chat 会话字段含引号/换行时不注入额外 frontmatter', async () => {
    const sessionId = 'sid"\ninjected: true';
    const { req, resObj, payload, status } = makeExchange({
      base: 'default',
      title: 'T',
      content: '正文',
      sessionId,
    });
    await handleSaveFromChat(req, resObj);

    if (status() !== 200) throw new Error(payload());
    expect(status()).toBe(200);
    const parsed = JSON.parse(payload()) as { docPath: string };
    const doc = readFileSync(join(home, 'knowledge', parsed.docPath), 'utf-8');
    const fm = parseKnowledgeFrontmatter(doc).frontmatter;
    expect(fm.savedFrom).toBe(sessionId);
    expect(fm.injected).toBeUndefined();
  });

  it('upload 标签与分类含引号/反斜杠时保持原值且不注入字段', async () => {
    const { req, resObj, payload, status } = makeExchange(
      {
        baseName: 'default',
        filename: 'note.md',
        data: Buffer.from('# note\nbody', 'utf-8').toString('base64'),
        category: 'x"y\ninjected: true',
        tags: ['a"b', 'c\\d'],
      },
      '/v1/knowledge/upload'
    );
    await handleKnowledgeUpload(req, resObj);

    if (status() !== 200) throw new Error(payload());
    expect(status()).toBe(200);
    const parsed = JSON.parse(payload()) as { docPath: string };
    const doc = readFileSync(join(home, 'knowledge', parsed.docPath), 'utf-8');
    const fm = parseKnowledgeFrontmatter(doc).frontmatter;
    expect(fm.category).toBe('x"y\ninjected: true');
    expect(fm.injected).toBeUndefined();
    expect(fm.tags).toBe('a"b, c\\d');
  });
});
