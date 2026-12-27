/**
 * Issue #747：批量删除遇到目录 id 应跳过目录，不中断整批。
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
import { setBroadcastHandler } from '@openliri/infra/utils/eventBroadcast';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleBatchDeleteKnowledge } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let broadcasts: Array<{ event: string; data?: Record<string, unknown> }> = [];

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
  home = mkdtempSync(join(tmpdir(), 'kb-batch-del-dir-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default', 'sub'), { recursive: true });
  writeFileSync(
    join(home, 'knowledge', 'default', 'a.md'),
    '---\ntitle: A\n---\n\n# A',
    'utf-8'
  );
  broadcasts = [];
  setBroadcastHandler((event, data) => {
    broadcasts.push({ event, data });
  });
});

afterEach(() => {
  setBroadcastHandler(() => {});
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
  status: () => number;
  payload: () => string;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/batch-delete';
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
    status: () => status,
    payload: () => payload,
  };
}

describe('批量删除目录跳过', () => {
  it('目录 id 被跳过，合法文件仍删除', async () => {
    const ex = makeExchange({
      ids: ['default/sub', 'default/a.md'],
    });
    await handleBatchDeleteKnowledge(ex.req, ex.resObj);
    expect(ex.status()).toBe(200);
    expect(JSON.parse(ex.payload())).toEqual({ deleted: 1 });
    expect(existsSync(join(home, 'knowledge', 'default', 'a.md'))).toBe(false);
    expect(existsSync(join(home, 'knowledge', 'default', 'sub'))).toBe(true);
    expect(broadcasts.filter((b) => b.event === 'knowledge:deleted')).toEqual([
      { event: 'knowledge:deleted', data: { id: 'default/a.md' } },
    ]);
  });
});
