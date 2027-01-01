/**
 * Issue #2863：外部导入 ledger 串行化 + 原子写回归。
 * 并发导入同一 source 只创建 1 个会话；并发导入不同 source 两条 ledger 都保留。
 */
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
import {
  getExternalImportLedgerPath,
  handleImportExternalSession,
} from '../../src/infrastructure/http/handlers/session-external-import-handler';

const VALID_JSONL =
  '{"role":"user","content":"hello"}\n{"role":"assistant","content":"world"}\n';

describe('外部会话导入 ledger 并发安全（Issue #2863）', () => {
  let createdCount = 0;
  let nextId = 0;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    createSession: async () => {
      createdCount += 1;
      nextId += 1;
      return { id: `s-import-${nextId}`, title: 'Imported' };
    },
    deleteSession: async () => {},
    getChatManager: () => ({
      appendStreamEvent: async () => ({ ok: true }),
      ensureDurabilityBarrier: async () => {},
    }),
  };
  const spy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue(
    coreAPIStub as never
  );
  const prevDataDir = process.env.LIRI_DATA_DIR;
  let dataDir = '';

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'liri-import-concurrent-'));
    process.env.LIRI_DATA_DIR = dataDir;
    createdCount = 0;
    nextId = 0;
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
      broadcastEvent: () => {},
      sendError: () => {},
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

  test('并发导入同一 source 只创建 1 个会话，另一个返回 already_imported', async () => {
    const sourcePath = join(dataDir, 'same.jsonl');
    await fs.writeFile(sourcePath, VALID_JSONL, 'utf8');
    const results = await Promise.all([
      run({ sourcePath }),
      run({ sourcePath }),
      run({ sourcePath }),
    ]);
    expect(createdCount).toBe(1);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 201]);
    const ledger = JSON.parse(
      await fs.readFile(getExternalImportLedgerPath(), 'utf8')
    ) as { entries?: Record<string, unknown> };
    const entries = ledger.entries ?? {};
    expect(Object.keys(entries)).toHaveLength(1);
  });

  test('并发导入不同 source：两条 ledger 记录都在且原子写无 .tmp 残留', async () => {
    const a = join(dataDir, 'a.jsonl');
    const b = join(dataDir, 'b.jsonl');
    await fs.writeFile(a, VALID_JSONL, 'utf8');
    await fs.writeFile(
      b,
      '{"role":"user","content":"hi B"}\n{"role":"assistant","content":"ok B"}\n',
      'utf8'
    );
    const results = await Promise.all([
      run({ sourcePath: a }),
      run({ sourcePath: b }),
    ]);
    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(createdCount).toBe(2);
    const ledger = JSON.parse(
      await fs.readFile(getExternalImportLedgerPath(), 'utf8')
    ) as { entries?: Record<string, unknown> };
    expect(Object.keys(ledger.entries ?? {})).toHaveLength(2);
    const files = await fs.readdir(dataDir);
    expect(files.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);
  });
});
