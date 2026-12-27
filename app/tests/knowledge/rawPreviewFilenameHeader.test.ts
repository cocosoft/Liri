/**
 * Issue #295：raw-preview 中文 PDF 文件名需 RFC 5987 编码的 Content-Disposition。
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
const pdfBytes = Buffer.from('%PDF-1.4 test-bytes');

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
  home = mkdtempSync(join(tmpdir(), 'kb-raw-preview-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'raw'), { recursive: true });
  writeFileSync(join(home, 'knowledge', 'raw', '报告.pdf'), pdfBytes);
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(url: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  headers: () => Record<string, string>;
  body: () => unknown;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  (req as unknown as { url: string }).url = url;
  let status = 0;
  let headers: Record<string, string> = {};
  let body: unknown;
  const resObj = {
    writeHead: (code: number, hdrs?: Record<string, string>) => {
      status = code;
      headers = hdrs ?? {};
      return resObj;
    },
    end: (chunk?: unknown) => {
      body = chunk;
      return resObj;
    },
  } as unknown as http.ServerResponse;
  req.push(null);
  return {
    req,
    resObj,
    headers: () => headers,
    body: () => body,
    status: () => status,
  };
}

describe('handleKnowledgeRawPreview 文件名编码', () => {
  it('中文文件名使用 filename* RFC 5987 编码并返回 PDF 内容', async () => {
    const { req, resObj, headers, body, status } = makeExchange(
      `/v1/knowledge/raw-preview?file=${encodeURIComponent('raw/报告.pdf')}`
    );
    await handleKnowledgeRawPreview(req, resObj);

    expect(status()).toBe(200);
    const hdrs = headers();
    expect(hdrs['Content-Type']).toBe('application/pdf');
    expect(hdrs['Content-Disposition']).toContain(
      `filename*=UTF-8''${encodeURIComponent('报告.pdf')}`
    );
    expect(body()).toEqual(pdfBytes);
  });
});
