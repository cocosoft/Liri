/**
 * Issue #378：HTTP 导出支持 tags 查询过滤。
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
  home = mkdtempSync(join(tmpdir(), 'kb-http-export-tags-'));
  setUserDataDirOverride(home);
  const root = join(home, 'knowledge');
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'a.md'),
    '---\ntitle: A\ntags: ["t1"]\n---\n# A',
    'utf-8'
  );
  writeFileSync(
    join(root, 'b.md'),
    '---\ntitle: B\ntags: ["T2"]\n---\n# B',
    'utf-8'
  );
  writeFileSync(join(root, 'c.md'), '---\ntitle: C\n---\n# C', 'utf-8');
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

describe('HTTP 导出 tags 过滤', () => {
  it('tags 参数按任一命中过滤（大小写不敏感），缺省全部', async () => {
    const t2 = makeExchange('/v1/knowledge/export?tags=t2');
    await handleExportKnowledge(t2.req, t2.resObj);
    expect(t2.status()).toBe(200);
    expect(
      (
        JSON.parse(t2.payload()) as { files: Array<{ path: string }> }
      ).files.map((f) => f.path)
    ).toEqual(['b.md']);

    const multi = makeExchange('/v1/knowledge/export?tags=t1,t2');
    await handleExportKnowledge(multi.req, multi.resObj);
    expect(
      (
        JSON.parse(multi.payload()) as { files: Array<{ path: string }> }
      ).files.map((f) => f.path)
    ).toEqual(['a.md', 'b.md']);

    const all = makeExchange('/v1/knowledge/export');
    await handleExportKnowledge(all.req, all.resObj);
    expect(
      (
        JSON.parse(all.payload()) as { files: Array<{ path: string }> }
      ).files.map((f) => f.path)
    ).toEqual(['a.md', 'b.md', 'c.md']);
  });
});
