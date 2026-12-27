/**
 * Issue #888：handleCreateKnowledge 请求体/字段校验。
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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleCreateKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-create-body-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge'), { recursive: true });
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
  status: () => number;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge';
  let status = 0;
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: () => resObj,
  } as unknown as http.ServerResponse;
  req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('创建知识请求体校验', () => {
  it('非法 body/字段返回 400 不写文件；合法请求成功', async () => {
    for (const body of [
      null,
      [],
      { title: 123 },
      { title: 'T', category: 123 },
    ]) {
      const ex = makeExchange(body);
      await handleCreateKnowledge(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    const mdBefore = readdirSync(join(home, 'knowledge')).filter((f) =>
      f.endsWith('.md')
    );
    expect(mdBefore).toHaveLength(0);

    const ok = makeExchange({ title: 'Doc', content: 'body' });
    await handleCreateKnowledge(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    const docPath = join(home, 'knowledge', 'Doc.md');
    expect(existsSync(docPath)).toBe(true);
    expect(readFileSync(docPath, 'utf-8')).toContain('body');
  });
});
