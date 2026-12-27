/**
 * Issue #1071：handleKnowledgeCompile 请求体/字段校验。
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
import {
  getUserDataDirOverride,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { CoreAPIImpl } from '../../src/runtime/api/CoreAPIImpl';
import { handleKnowledgeCompile } from '../../src/infrastructure/http/handlers/knowledge-handlers';

let home: string;
let previousOverride: string | null;
let compileCalls = 0;

const aiSpy = spyOn(CoreAPIImpl.prototype, 'getAiOpsPort').mockImplementation(
  async () =>
    ({
      getAiServiceHandle: async () => ({}),
    }) as never
);
const opsSpy = spyOn(
  CoreAPIImpl.prototype,
  'getKnowledgeOpsPort'
).mockImplementation(
  async () =>
    ({
      runKnowledgeCompile: async () => {
        compileCalls++;
      },
    }) as never
);

afterAll(() => {
  aiSpy.mockRestore();
  opsSpy.mockRestore();
});

beforeEach(() => {
  previousOverride = getUserDataDirOverride();
  home = mkdtempSync(join(tmpdir(), 'kb-compile-body-'));
  setUserDataDirOverride(home);
  compileCalls = 0;
});

afterEach(() => {
  setUserDataDirOverride(previousOverride);
  try {
    rmSync(home, { recursive: true, force: true });
  } catch {
    // Windows 临时目录句柄释放滞后时交给系统清理
  }
});

function makeExchange(raw: string): {
  req: http.IncomingMessage;
  resObj: http.ServerResponse;
  status: () => number;
} {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-length': String(Buffer.byteLength(raw)),
  };
  (req as unknown as { url: string }).url = '/v1/knowledge/compile';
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

async function waitForCompile(): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if (compileCalls > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('编译请求体校验', () => {
  it('非法 body/字段返回 400 不启动编译；合法请求 202', async () => {
    const badBodies = [
      'null',
      '[]',
      'not-json',
      JSON.stringify({ domain: 123 }),
      JSON.stringify({ force: 'yes' }),
    ];
    for (const raw of badBodies) {
      const ex = makeExchange(raw);
      await handleKnowledgeCompile(ex.req, ex.resObj);
      expect(ex.status()).toBe(400);
    }
    await waitForCompile();
    expect(compileCalls).toBe(0);

    const ok = makeExchange(JSON.stringify({ force: false }));
    await handleKnowledgeCompile(ok.req, ok.resObj);
    expect(ok.status()).toBe(202);
    await waitForCompile();
    expect(compileCalls).toBe(1);

    const missing = makeExchange(JSON.stringify({ domain: 'missing' }));
    await handleKnowledgeCompile(missing.req, missing.resObj);
    expect(missing.status()).toBe(400);
  });
});
