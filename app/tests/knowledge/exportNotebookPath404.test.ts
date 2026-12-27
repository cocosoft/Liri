/**
 * Issue #515：export-to-notebook 目录/不存在路径应返回 404。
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
import { handleExportToNotebook } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-export-notebook-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'default', 'a.md'),
    '# A\nbody',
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
  (req as unknown as { url: string }).url = '/v1/knowledge/export-to-notebook';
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

describe('export-to-notebook 路径校验', () => {
  it('目录/不存在路径返回 404，正常文件返回 200', async () => {
    const dirRes = makeExchange({ docPath: 'default' });
    await handleExportToNotebook(dirRes.req, dirRes.resObj);
    expect(dirRes.status()).toBe(404);
    expect(
      (JSON.parse(dirRes.payload()) as { error: { message: string } }).error
        .message
    ).toBe('文档不存在');

    const missRes = makeExchange({ docPath: 'default/missing.md' });
    await handleExportToNotebook(missRes.req, missRes.resObj);
    expect(missRes.status()).toBe(404);

    const okRes = makeExchange({ docPath: 'default/a.md' });
    await handleExportToNotebook(okRes.req, okRes.resObj);
    expect(okRes.status()).toBe(200);
    expect(
      (JSON.parse(okRes.payload()) as { exportPath: string }).exportPath
    ).toContain('a');
  });
});
