import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type http from 'http';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import { handleImportExternalSession } from '../../src/infrastructure/http/handlers/session-external-import-handler';

describe('外部会话导入广播 session:created（Issue #1741）', () => {
  const broadcasts: Array<{ event: string; data?: Record<string, unknown> }> =
    [];
  const appended: string[] = [];
  let deleteCalls = 0;
  let appendShouldFail = false;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    createSession: async () => ({ id: 's-imp-1', title: 'Imported' }),
    deleteSession: async () => {
      deleteCalls++;
    },
    getChatManager: () => ({
      appendStreamEvent: async (_sid: string, event: { type?: string }) => {
        if (appendShouldFail) return { ok: false };
        appended.push(event.type ?? '');
        return { ok: true };
      },
      ensureDurabilityBarrier: async () => {},
    }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  const prevDataDir = process.env.LIRI_DATA_DIR;
  let dataDir = '';
  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'liri-import-broadcast-'));
    process.env.LIRI_DATA_DIR = dataDir;
    broadcasts.length = 0;
    appended.length = 0;
    deleteCalls = 0;
    appendShouldFail = false;
  });
  afterEach(async () => {
    if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = prevDataDir;
    if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
  });
  afterAll(() => spy.mockRestore());

  async function run(body: Record<string, unknown>) {
    let status = 0;
    let payload = '';
    const ctx = {
      readRequestBody: async () => JSON.stringify(body),
      broadcastEvent: (event: string, data?: Record<string, unknown>) => {
        broadcasts.push({ event, data });
      },
      sendError: () => {
        status = 500;
      },
    } as unknown as HandlerCtx;
    const req = {
      method: 'POST',
      headers: {},
      url: '/',
    } as unknown as http.IncomingMessage;
    const res = {
      headersSent: false,
      writeHead: (code: number) => {
        status = code;
        res.headersSent = true;
      },
      end: (chunk?: string) => {
        payload = chunk ?? '';
      },
    } as unknown as http.ServerResponse & { headersSent: boolean };
    await handleImportExternalSession(ctx, req, res);
    return { status, payload };
  }

  test('成功导入 201 且广播 session:created', async () => {
    const result = await run({
      title: 'Imported',
      content:
        '{"role":"user","content":"hello"}\n{"role":"assistant","content":"world"}\n',
    });
    expect(result.status).toBe(201);
    expect(appended.length).toBeGreaterThan(0);
    expect(
      broadcasts.some(
        (b) => b.event === 'session:created' && b.data?.id === 's-imp-1'
      )
    ).toBe(true);
  });

  test('事件写入失败回滚不广播 session:created', async () => {
    appendShouldFail = true;
    const result = await run({
      title: 'Imported',
      content:
        '{"role":"user","content":"hello"}\n{"role":"assistant","content":"world"}\n',
    });
    expect(result.status).toBe(500);
    expect(deleteCalls).toBe(1);
    expect(broadcasts.some((b) => b.event === 'session:created')).toBe(false);
  });
});
