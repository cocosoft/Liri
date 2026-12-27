/**
 * Issue #941：快照/回收站维护处理器请求体校验。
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
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import {
  handleRestoreSnapshot,
  handleRestoreTrash,
  handleTrashKnowledge,
} from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

let home: string;
let previousOverride: string | null;
let restoreCalls = 0;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      getDefaultKnowledgeRoot: async () => join(home, 'knowledge'),
      restoreKnowledgeSnapshot: async () => {
        restoreCalls++;
        return 'restored content';
      },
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
  home = mkdtempSync(join(tmpdir(), 'kb-maint-body-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
  restoreCalls = 0;
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(
  raw: string,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = url;
  let status = 0;
  const resObj = {
    writeHead: (code: number) => {
      status = code;
      return resObj;
    },
    end: () => resObj,
  } as unknown as http.ServerResponse;
  req.push(raw);
  req.push(null);
  return { req, resObj, status: () => status };
}

describe('维护处理器请求体校验', () => {
  it('非法 body/字段返回 400 不调用端口；合法快照恢复成功', async () => {
    for (const raw of [
      'null',
      '[]',
      'not-json',
      '{"title":123,"snapshot":"x"}',
    ]) {
      const ex = makeExchange(raw, '/v1/knowledge/restore-snapshot');
      await handleRestoreSnapshot(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    for (const raw of ['null', '[]', 'not-json', '{"docPath":123}']) {
      const trash = makeExchange(raw, '/v1/knowledge/trash');
      await handleTrashKnowledge(trash.req, trash.resObj);
      expect(trash.status()).toBe(400);

      const restore = makeExchange(raw, '/v1/knowledge/restore-trash');
      await handleRestoreTrash(restore.req, restore.resObj);
      expect(restore.status()).toBe(400);
    }
    expect(restoreCalls).toBe(0);

    const ok = makeExchange(
      JSON.stringify({ title: 'Doc', snapshot: 'snap.md' }),
      '/v1/knowledge/restore-snapshot'
    );
    await handleRestoreSnapshot(ok.req, ok.resObj);
    expect(ok.status()).toBe(200);
    expect(restoreCalls).toBe(1);
  });
});
