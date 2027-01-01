/**
 * #2831：项目工作项端点的 sandboxPath 租户边界校验。
 */
import { Readable } from 'stream';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';
import {
  handleCreateProjectWorkItem,
  handleListProjectWorkItems,
} from '../../src/infrastructure/http/handlers/project-work-items-handler';

const roots: string[] = [];
let projectStub: { id: string; sandboxPath: string; workspaceId?: string } | null =
  null;
let getWorkspaceContextCalls = 0;

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => ({ get: () => projectStub }),
    getWorkspaceContext: async () => {
      getWorkspaceContextCalls++;
      return {
        getWorkItemStore: () => ({ list: () => [] }),
      };
    },
  }),
} as never);

afterEach(() => {
  projectStub = null;
  getWorkspaceContextCalls = 0;
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* 清理失败不阻断 */
    }
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'liri-project-work-items-scope-'));
  roots.push(root);
  return root;
}

function makeReq(body?: string): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf8')]
  );
  return Object.assign(stream, {
    method: body === undefined ? 'GET' : 'POST',
    url: '/',
    headers: {},
  }) as unknown as http.IncomingMessage;
}

function makeRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    res,
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
  };
}

describe('项目工作项 —— sandboxPath 租户边界（#2831）', () => {
  test('已认证身份访问租户根外 sandbox：list/create 均 403 且不触碰工作项存储', async () => {
    const dataRoot = makeRoot();
    const outside = makeRoot();
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      const principal = {
        tenantId: 'tenant-a',
        userId: 'user-a',
        roles: ['user'],
      };
      const root = resolveScopedWorkspaceRoot(principal);
      mkdirSync(root, { recursive: true });
      projectStub = {
        id: 'proj_x',
        sandboxPath: outside,
        workspaceId: 'default',
      };

      const listCall = makeRes();
      await runWithPrincipal(principal, () =>
        handleListProjectWorkItems(
          makeReq(),
          listCall.res,
          'proj_x'
        )
      );
      expect(listCall.read().status).toBe(403);

      const createCall = makeRes();
      await runWithPrincipal(principal, () =>
        handleCreateProjectWorkItem(
          makeReq(JSON.stringify({ title: '越界工作项' })),
          createCall.res,
          'proj_x'
        )
      );
      expect(createCall.read().status).toBe(403);
      expect(getWorkspaceContextCalls).toBe(0);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
    }
  });

  test('已认证身份访问租户根内 sandbox：正常放行', async () => {
    const dataRoot = makeRoot();
    const prev = process.env.LIRI_DATA_DIR;
    process.env.LIRI_DATA_DIR = dataRoot;
    try {
      const principal = {
        tenantId: 'tenant-a',
        userId: 'user-a',
        roles: ['user'],
      };
      const root = resolveScopedWorkspaceRoot(principal);
      const inside = join(root, 'proj_x');
      mkdirSync(inside, { recursive: true });
      projectStub = {
        id: 'proj_x',
        sandboxPath: inside,
        workspaceId: 'default',
      };

      const call = makeRes();
      await runWithPrincipal(principal, () =>
        handleListProjectWorkItems(makeReq(), call.res, 'proj_x')
      );
      expect(call.read().status).toBe(200);
      expect(getWorkspaceContextCalls).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
    }
  });
});
