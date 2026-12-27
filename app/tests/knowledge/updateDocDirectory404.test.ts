/**
 * Issue #693：handleUpdateKnowledgeDoc 传目录路径应返回 404。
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
  home = mkdtempSync(join(tmpdir(), 'kb-update-dir-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'default', 'a.md'),
    '# A\norig',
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
  status: () => number;
} {
  const raw = JSON.stringify(body);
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

describe('更新文档目录路径', () => {
  it('目录路径返回 404，正常文件更新成功', async () => {
    const dir = makeExchange({ docPath: 'default', content: '# X' });
    await handleUpdateKnowledgeDoc(dir.req, dir.resObj);
    expect(dir.status()).toBe(404);
    expect(existsSync(join(home, 'knowledge', 'default', 'a.md'))).toBe(true);
    expect(
      readFileSync(join(home, 'knowledge', 'default', 'a.md'), 'utf-8')
    ).toBe('# A\norig');

    const file = makeExchange({
      docPath: 'default/a.md',
      content: '# Updated',
    });
    await handleUpdateKnowledgeDoc(file.req, file.resObj);
    expect(file.status()).toBe(200);
    expect(
      readFileSync(join(home, 'knowledge', 'default', 'a.md'), 'utf-8')
    ).toContain('# Updated');
  });
});
