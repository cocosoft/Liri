/**
 * Issue #416：回收站列表应大小写不敏感识别 .md 文件。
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
import { handleListKnowledgeTrash } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-trash-uppercase-'));
  setUserDataDirOverride(home);
  const trash = join(home, 'knowledge', '.knowledge-trash', 'default');
  mkdirSync(trash, { recursive: true });
  writeFileSync(join(trash, 'A.MD'), '# A', 'utf-8');
  writeFileSync(join(trash, 'b.md'), '# B', 'utf-8');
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

describe('回收站列表大小写扩展名', () => {
  it('列出 .MD 与 .md 条目', async () => {
    const { req, resObj, payload, status } = makeExchange(
      '/v1/knowledge/trash'
    );
    await handleListKnowledgeTrash(req, resObj);
    expect(status()).toBe(200);
    const items = (
      JSON.parse(payload()) as { items: Array<{ docPath: string }> }
    ).items;
    expect(items.map((i) => i.docPath).sort()).toEqual([
      'default/A.MD',
      'default/b.md',
    ]);
  });
});
