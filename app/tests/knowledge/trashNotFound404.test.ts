/**
 * Issue #245：回收站 trash/restore/purge 目标不存在应返回 404。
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
  handleTrashKnowledge,
  handleRestoreTrash,
  handlePurgeKnowledgeTrash,
} from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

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
const clearCacheSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {});

afterAll(() => {
  opsSpy.mockRestore();
  clearCacheSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-trash-404-'));
  setUserDataDirOverride(home);
  mkdirSync(join(home, 'knowledge', 'default'), { recursive: true });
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
  body: unknown | undefined,
  url: string
): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  const raw = body === undefined ? undefined : JSON.stringify(body);
  (req as unknown as { headers: Record<string, string> }).headers = raw
    ? { 'content-length': String(Buffer.byteLength(raw)) }
    : {};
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
  if (raw) req.push(raw);
  req.push(null);
  return {
    req,
    resObj,
    payload: () => payload,
    status: () => status,
  };
}

describe('回收站不存在目标返回 404', () => {
  it('trash/restore/purge 不存在目标均返回 404', async () => {
    const trashRes = makeExchange(
      { docPath: 'default/missing.md' },
      '/v1/knowledge/trash'
    );
    await handleTrashKnowledge(trashRes.req, trashRes.resObj);
    expect(trashRes.status()).toBe(404);

    const restoreRes = makeExchange(
      { docPath: 'default/missing.md' },
      '/v1/knowledge/restore-trash'
    );
    await handleRestoreTrash(restoreRes.req, restoreRes.resObj);
    expect(restoreRes.status()).toBe(404);

    const purgeRes = makeExchange(
      undefined,
      '/v1/knowledge/trash?docPath=default/missing.md'
    );
    await handlePurgeKnowledgeTrash(purgeRes.req, purgeRes.resObj);
    expect(purgeRes.status()).toBe(404);
  });
});
