/**
 * Issue #375：HTTP 导出 base=根目录 应仅导出根目录文档。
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
import { handleExportKnowledge } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-http-export-root-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(join(root, 'default'), { recursive: true });
  mkdirSync(join(root, 'other'), { recursive: true });
  writeFileSync(join(root, 'root.md'), '# Root', 'utf-8');
  writeFileSync(join(root, 'default', 'a.md'), '# A', 'utf-8');
  writeFileSync(join(root, 'other', 'b.md'), '# B', 'utf-8');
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
  payload: () => string;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {};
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
  req.push(null);
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

describe('HTTP 导出 base=根目录', () => {
  it('仅导出根目录文档，不混入 base 文档', async () => {
    const { req, resObj, payload, status } = makeExchange(
      `/v1/knowledge/export?base=${encodeURIComponent('根目录')}`
    );
    await handleExportKnowledge(req, resObj);
    expect(status()).toBe(200);
    const manifest = JSON.parse(payload()) as {
      base: string;
      files: Array<{ path: string }>;
    };
    expect(manifest.base).toBe('根目录');
    expect(manifest.files.map((f) => f.path)).toEqual(['root.md']);
  });
});
