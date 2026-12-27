/**
 * Issue #966：handleUpdateKnowledgeDoc 请求体/字段校验。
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
  home = mkdtempSync(join(tmpdir(), 'kb-update-body-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'default', 'a.md'),
    '---\ntitle: A\n---\n\norig',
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

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/docs';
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

describe('更新文档请求体校验', () => {
  it('非法 body/字段返回 400 不改文件；合法更新成功', async () => {
    const filePath = join(home, 'knowledge', 'default', 'a.md');
    const before = readFileSync(filePath, 'utf-8');
    const badBodies = [
      'null',
      '[]',
      'not-json',
      JSON.stringify({ docPath: 123, content: 'x' }),
      JSON.stringify({ docPath: 'default/a.md', content: 'x', base: 123 }),
      JSON.stringify({ docPath: 'default/a.md', content: 'x', tags: 't1' }),
    ];
    for (const raw of badBodies) {
      const ex = makeExchange(raw);
      await handleUpdateKnowledgeDoc(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
      expect(readFileSync(filePath, 'utf-8')).toBe(before);
    }

    const ok = makeExchange(
      JSON.stringify({ docPath: 'default/a.md', content: '# Updated' })
    );
    await handleUpdateKnowledgeDoc(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(readFileSync(filePath, 'utf-8')).toContain('# Updated');
  });
});
