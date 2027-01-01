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
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';
import type { Principal } from '@openliri/kernel/identity/principal';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';

const ALICE: Principal = {
  tenantId: 'acme',
  userId: 'alice',
  roles: ['user'],
};

const VALID_JSONL =
  '{"role":"user","content":"hello"}\n{"role":"assistant","content":"world"}\n';

describe('外部会话导入路径边界（Issue #2862）', () => {
  let createdCount = 0;
  const coreAPIStub = {
    ensureSessionsLoaded: async () => {},
    createSession: async () => {
      createdCount += 1;
      return { id: 's-scope-1', title: 'Imported' };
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
  let outsideDir = '';

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(join(tmpdir(), 'liri-import-scope-data-'));
    outsideDir = await fs.mkdtemp(join(tmpdir(), 'liri-import-scope-out-'));
    process.env.LIRI_DATA_DIR = dataDir;
    createdCount = 0;
  });

  afterEach(async () => {
    if (prevDataDir === undefined) delete process.env.LIRI_DATA_DIR;
    else process.env.LIRI_DATA_DIR = prevDataDir;
    if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
    if (outsideDir) await fs.rm(outsideDir, { recursive: true, force: true });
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

  test('允许目录（scoped data dir）内的文件可正常导入', async () => {
    const sourcePath = join(dataDir, 'allowed.jsonl');
    await fs.writeFile(sourcePath, VALID_JSONL, 'utf8');

    const result = await run({ sourcePath });

    expect(result.status).toBe(201);
    expect(createdCount).toBe(1);
  });

  test('越界绝对路径在读取前被 403 拒绝', async () => {
    const sourcePath = join(outsideDir, 'secret.jsonl');
    await fs.writeFile(sourcePath, VALID_JSONL, 'utf8');

    const result = await run({ sourcePath });

    expect(result.status).toBe(403);
    expect(result.payload).toContain('不在允许的目录范围内');
    expect(createdCount).toBe(0);
  });

  test('相对路径与父级遍历被 400 拒绝', async () => {
    const sibling = join(outsideDir, 'secret.jsonl');
    await fs.writeFile(sibling, VALID_JSONL, 'utf8');

    const relative = await run({ sourcePath: 'allowed.jsonl' });
    const traversal = await run({
      sourcePath: `${dataDir}/../liri-import-scope-out-/secret.jsonl`,
    });

    expect(relative.status).toBe(400);
    expect(traversal.status).toBe(400);
    expect(createdCount).toBe(0);
  });

  test('允许目录内指向外部的符号链接/junction 逃逸被 403 拒绝', async () => {
    const linkDir = join(dataDir, 'escape-link');
    try {
      await fs.symlink(
        outsideDir,
        linkDir,
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      // @ignore-catch — 平台不允许创建链接时跳过该用例
      return;
    }
    const sourcePath = join(linkDir, 'secret.jsonl');
    await fs.writeFile(join(outsideDir, 'secret.jsonl'), VALID_JSONL, 'utf8');

    const result = await run({ sourcePath });

    expect(result.status).toBe(403);
    expect(createdCount).toBe(0);
  });

  test('租户 ALICE 不能导入共享/本地目录文件，但可使用自己 scoped workspace', async () => {
    const sharedSource = join(dataDir, 'shared.jsonl');
    await fs.writeFile(sharedSource, VALID_JSONL, 'utf8');
    const denied = await runWithPrincipal(ALICE, () =>
      run({ sourcePath: sharedSource })
    );
    expect(denied.status).toBe(403);
    expect(createdCount).toBe(0);

    const aliceRoot = resolveScopedWorkspaceRoot(ALICE);
    await fs.mkdir(aliceRoot, { recursive: true });
    const aliceSource = join(aliceRoot, 'alice.jsonl');
    await fs.writeFile(aliceSource, VALID_JSONL, 'utf8');
    const allowed = await runWithPrincipal(ALICE, () =>
      run({ sourcePath: aliceSource })
    );
    expect(allowed.status).toBe(201);
    expect(createdCount).toBe(1);
  });
});
