/**
 * Issue #574：raw-files 列表应跳过 raw 子目录。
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
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleGetRawFiles } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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

afterAll(() => {
  opsSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-raw-files-dirs-'));
  setUserDataDirOverride(home);
  const raw = join(home, 'knowledge', 'raw');
  mkdirSync(join(raw, 'sub'), { recursive: true });
  writeFileSync(join(raw, 'a.txt'), 'hello', 'utf-8');
  writeFileSync(
    join(raw, 'a.txt.meta.json'),
    JSON.stringify({ category: 'C', source: 'upload' }),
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

function makeExchange(): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  (req as unknown as { url: string }).url = '/v1/knowledge/raw-files';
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

describe('raw-files 跳过目录', () => {
  it('仅返回普通文件并正确配对 meta', async () => {
    const { req, resObj, payload, status } = makeExchange();
    await handleGetRawFiles(req, resObj);
    expect(status()).toBe(200);
    const body = JSON.parse(payload()) as {
      files: Array<{
        fileName: string;
        category: string | null;
        source: string | null;
      }>;
      totalCount: number;
    };
    expect(body.totalCount).toBe(1);
    expect(body.files.map((f) => f.fileName)).toEqual(['a.txt']);
    expect(body.files[0]?.category).toBe('C');
    expect(body.files[0]?.source).toBe('upload');
  });
});
