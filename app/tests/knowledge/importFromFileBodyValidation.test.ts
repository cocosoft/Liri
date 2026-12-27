/**
 * Issue #940：handleImportFromFile 请求体/字段校验。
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
import { handleImportFromFile } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-import-body-'));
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

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/import-from-file';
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

describe('import-from-file 请求体校验', () => {
  it('非法 body/字段返回 400 不写文件；合法导入成功', async () => {
    const source = join(home, 'src.txt');
    writeFileSync(source, '# Src\nbody', 'utf-8');
    const badBodies = [
      'null',
      '[]',
      'not-json',
      JSON.stringify({ filePath: 123 }),
      JSON.stringify({ filePath: source, baseName: 123 }),
      JSON.stringify({ filePath: source, tags: 't1' }),
    ];
    for (const raw of badBodies) {
      const ex = makeExchange(raw);
      await handleImportFromFile(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    expect(existsSync(join(home, 'knowledge', 'default', 'src.md'))).toBe(
      false
    );

    const ok = makeExchange(
      JSON.stringify({ filePath: source, baseName: 'default' })
    );
    await handleImportFromFile(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(existsSync(join(home, 'knowledge', 'default', 'src.md'))).toBe(true);
  });
});
