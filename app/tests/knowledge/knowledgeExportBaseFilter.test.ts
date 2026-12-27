/**
 * Issue #206：导出指定 base 时不得混入根目录文档。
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
  home = mkdtempSync(join(tmpdir(), 'kb-export-base-'));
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

describe('handleExportKnowledge base 过滤', () => {
  it('指定 base=default 时只导出 default 目录文档', async () => {
    const { req, resObj, payload, status } = makeExchange(
      '/v1/knowledge/export?base=default'
    );
    await handleExportKnowledge(req, resObj);

    expect(status()).toBe(200);
    const manifest = JSON.parse(payload()) as {
      base: string;
      files: Array<{ path: string }>;
    };
    expect(manifest.base).toBe('default');
    expect(manifest.files.map((f) => f.path)).toEqual(['default/a.md']);
  });

  it('未指定 base 时导出全部文档', async () => {
    const { req, resObj, payload, status } = makeExchange(
      '/v1/knowledge/export'
    );
    await handleExportKnowledge(req, resObj);

    expect(status()).toBe(200);
    const manifest = JSON.parse(payload()) as {
      files: Array<{ path: string }>;
    };
    expect(manifest.files.map((f) => f.path).sort()).toEqual([
      'default/a.md',
      'other/b.md',
      'root.md',
    ]);
  });
});
