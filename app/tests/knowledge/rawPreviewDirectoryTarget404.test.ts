/**
 * Issue #867：handleKnowledgeRawPreview 目录目标返回 404 而非 500。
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
import { handleKnowledgeRawPreview } from '../../src/infrastructure/http/handlers/knowledge-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-raw-preview-dir-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'raw', 'foo.pdf'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'raw', 'ok.pdf'),
    Buffer.from('%PDF-1.4 ok')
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

function makeExchange(file: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
  body: () => Buffer;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  (req as unknown as { url: string }).url =
    `/v1/knowledge/raw-preview?file=${encodeURIComponent(file)}`;
  let status = 0;
  const chunks: Buffer[] = [];
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: (chunk?: Buffer | string) => {
      if (chunk)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return resObj;
    },
  } as unknown as http.ServerResponse;
  req.push(null);
  return {
    req,
    resObj,
    status: () => status,
    body: () => Buffer.concat(chunks),
  };
}

describe('raw 预览目录目标', () => {
  it('同名目录返回 404；普通 PDF 正常预览', async () => {
    const dir = makeExchange('raw/foo.pdf');
    await handleKnowledgeRawPreview(dir.req, dir.resObj);
    expect(dir.status()).toBe(404);

    const ok = makeExchange('raw/ok.pdf');
    await handleKnowledgeRawPreview(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(ok.body().toString()).toBe('%PDF-1.4 ok');
  });
});
