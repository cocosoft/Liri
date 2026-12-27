/**
 * Issue #282：restore-snapshot 恢复后需清缓存并广播。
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
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import { setBroadcastHandler } from '@openliri/infra/utils/eventBroadcast';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleRestoreSnapshot } from '../../src/infrastructure/http/handlers/knowledge-maintenance-handlers';

let home: string;
let restoreResult: string | null;
let broadcasts: Array<{ event: string; data?: Record<string, unknown> }>;
let clearCalls: number;

const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      restoreKnowledgeSnapshot: async () => restoreResult,
    }) as never
);
const clearSpy = spyOn(
  CoreAPIImpl.prototype,
  'clearKnowledgeDocsCache'
).mockImplementation(async () => {
  clearCalls++;
});

afterAll(() => {
  opsSpy.mockRestore();
  clearSpy.mockRestore();
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'kb-snapshot-cache-'));
  restoreResult = 'restored content';
  broadcasts = [];
  clearCalls = 0;
  setBroadcastHandler((event, data) => {
    broadcasts.push({ event, data });
  });
});

afterEach(() => {
  setBroadcastHandler(() => {});
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(body: unknown): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  payload: () => string;
  status: () => number;
} {
  const raw = JSON.stringify(body);
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/restore-snapshot';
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
    payload: () => payload,
    status: () => status,
  };
}

describe('handleRestoreSnapshot 缓存与广播', () => {
  it('恢复成功清缓存并广播 knowledge:updated', async () => {
    const { req, resObj, status } = makeExchange({
      title: 'Doc',
      snapshot: 'snapshot_2026-07-12T05-30-00-000Z.md',
    });
    await handleRestoreSnapshot(req, resObj);
    expect(status()).toBe(200);
    expect(clearCalls).toBe(1);
    expect(broadcasts).toContainEqual({
      event: 'knowledge:updated',
      data: { id: 'Doc' },
    });
  });

  it('恢复失败不触发缓存清理与广播', async () => {
    restoreResult = null;
    const { req, resObj, status } = makeExchange({
      title: 'Doc',
      snapshot: 'snapshot_2026-07-12T05-30-00-000Z.md',
    });
    await handleRestoreSnapshot(req, resObj);
    expect(status()).toBe(404);
    expect(clearCalls).toBe(0);
    expect(broadcasts).toEqual([]);
  });
});
