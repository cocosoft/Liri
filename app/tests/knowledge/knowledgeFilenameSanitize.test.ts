/**
 * Issue #184：创建/聊天保存文档文件名需统一 sanitizeFileName。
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
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { parseKnowledgeFrontmatter } from '@openliri/knowledge/frontmatter';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleCreateKnowledge,
  handleSaveFromChat,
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
  home = mkdtempSync(join(tmpdir(), 'kb-filename-sanitize-'));
  setUserDataDirOverride(home);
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

describe('创建/聊天保存文件名清洗', () => {
  it('创建文档标题含换行/全角冒号时生成合法文件名', async () => {
    const title = 'Line1\nLine2：a';
    const { req, resObj, payload, status } = makeExchange(
      { title, content: 'body', category: '根目录' },
      '/v1/knowledge'
    );
    await handleCreateKnowledge(req, resObj);

    if (status() !== 200) throw new Error(payload());
    const body = JSON.parse(payload()) as { docPath: string };
    const name = basename(body.docPath);
    expect(name).not.toContain('\n');
    expect(name).not.toContain('：');
    expect(existsSync(join(home, 'knowledge', body.docPath))).toBe(true);
  });

  it('聊天保存标题含换行时文件名与标题元数据均正确', async () => {
    const title = 'a\nb';
    const { req, resObj, payload, status } = makeExchange(
      { base: 'default', title, content: 'body' },
      '/v1/knowledge/save-from-chat'
    );
    await handleSaveFromChat(req, resObj);

    if (status() !== 200) throw new Error(payload());
    const body = JSON.parse(payload()) as { docPath: string };
    const name = basename(body.docPath);
    expect(name).not.toContain('\n');
    const doc = readFileSync(join(home, 'knowledge', body.docPath), 'utf-8');
    expect(parseKnowledgeFrontmatter(doc).frontmatter.title).toBe(title);
  });
});
