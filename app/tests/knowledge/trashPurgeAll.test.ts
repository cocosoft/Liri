/**
 * Issue #401：无 docPath 调用 DELETE /v1/knowledge/trash 清空回收站。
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
import { handlePurgeKnowledgeTrash } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
  home = mkdtempSync(join(tmpdir(), 'kb-trash-purge-all-'));
  setUserDataDirOverride(home);
  const trash = join(home, 'knowledge', '.knowledge-trash', 'default');
  mkdirSync(trash, { recursive: true });
  writeFileSync(join(trash, 'a.md'), '# A', 'utf-8');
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

describe('回收站一键清空', () => {
  it('无 docPath 清空全部回收站内容且幂等', async () => {
    const first = makeExchange('/v1/knowledge/trash');
    await handlePurgeKnowledgeTrash(first.req, first.resObj);
    expect(first.status()).toBe(200);
    expect(JSON.parse(first.payload())).toEqual({ purged: true });
    expect(existsSync(join(home, 'knowledge', '.knowledge-trash'))).toBe(false);

    const second = makeExchange('/v1/knowledge/trash');
    await handlePurgeKnowledgeTrash(second.req, second.resObj);
    expect(second.status()).toBe(200);
  });
});
