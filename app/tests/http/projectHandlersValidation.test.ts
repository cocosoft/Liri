import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'stream';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let createCalls = 0;
let updateCalls = 0;

const fakeProject = {
  id: 'proj_x',
  workspaceId: 'default',
  name: 'P',
  description: '',
  status: 'active',
  phase: 'active',
  workItemIds: [],
  pdcaIds: [],
  createdAt: '2026-12-27T00:00:00.000Z',
  updatedAt: '2026-12-27T00:00:00.000Z',
};

const fakeStore = {
  get: () => fakeProject,
  create: () => {
    createCalls++;
    return fakeProject;
  },
  update: () => {
    updateCalls++;
    return fakeProject;
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => fakeStore,
  }),
  getProjectOpsPort: async () => ({
    migrateLegacyFiles: async () => ({ copied: 0, skipped: 0 }),
    migrateWorktrees: async () => ({ created: 0, skipped: 0 }),
  }),
} as never);

const {
  handleCreateProject,
  handleUpdateProject,
  handleSetProjectAutonomy,
  handleRelocateProject,
  handleMigrateProjects,
} = await import('../../src/infrastructure/http/handlers/project-handlers');

afterEach(() => {
  createCalls = 0;
  updateCalls = 0;
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

function makeReq(
  method: string,
  url: string,
  body?: string
): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf8')]
  );
  return Object.assign(stream, {
    method,
    url,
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

describe('project-handlers — 非法 JSON 返回 400', () => {
  test('create/update/autonomy/relocate/migrate 非法 JSON 均返回 400', async () => {
    const cases: Array<{
      name: string;
      run: (res: http.ServerResponse) => Promise<void>;
    }> = [
      {
        name: 'create',
        run: (res) =>
          handleCreateProject(makeReq('POST', '/v1/projects', '{bad'), res),
      },
      {
        name: 'update',
        run: (res) =>
          handleUpdateProject(
            makeReq('PATCH', '/v1/projects/proj_x', '{bad'),
            res,
            'proj_x'
          ),
      },
      {
        name: 'autonomy',
        run: (res) =>
          handleSetProjectAutonomy(
            makeReq('PUT', '/v1/projects/proj_x/autonomy', '{bad'),
            res,
            'proj_x'
          ),
      },
      {
        name: 'relocate',
        run: (res) =>
          handleRelocateProject(
            makeReq('POST', '/v1/projects/proj_x/relocate', '{bad'),
            res,
            'proj_x'
          ),
      },
      {
        name: 'migrate',
        run: (res) =>
          handleMigrateProjects(
            makeReq('POST', '/v1/projects/migrate', '{bad'),
            res
          ),
      },
    ];

    for (const c of cases) {
      const { res, read } = makeRes();
      await c.run(res);
      expect(read().status, c.name).toBe(400);
    }
    expect(createCalls).toBe(0);
    expect(updateCalls).toBe(0);
  });
});

describe('project-handlers — create/update 字段类型校验', () => {
  test('create name 非字符串返回 400 且不创建', async () => {
    const { res, read } = makeRes();
    await handleCreateProject(
      makeReq('POST', '/v1/projects', JSON.stringify({ name: 123 })),
      res
    );
    expect(read().status).toBe(400);
    expect(createCalls).toBe(0);
  });

  test('update 非法 status 返回 400 且不更新', async () => {
    const { res, read } = makeRes();
    await handleUpdateProject(
      makeReq(
        'PATCH',
        '/v1/projects/proj_x',
        JSON.stringify({ status: 'bogus' })
      ),
      res,
      'proj_x'
    );
    expect(read().status).toBe(400);
    expect(updateCalls).toBe(0);
  });

  test('update tags 含非字符串元素返回 400 且不更新', async () => {
    const { res, read } = makeRes();
    await handleUpdateProject(
      makeReq(
        'PATCH',
        '/v1/projects/proj_x',
        JSON.stringify({ tags: ['ok', 123] })
      ),
      res,
      'proj_x'
    );
    expect(read().status).toBe(400);
    expect(updateCalls).toBe(0);
  });
});

describe('project-handlers — 创建项目 sandboxPath 租户边界（#2326）', () => {
  test('已认证身份越界返回 403 且不创建；根内路径允许创建', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'project-scope-'));
    const outside = mkdtempSync(join(tmpdir(), 'project-outside-'));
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

      const denied = makeRes();
      await runWithPrincipal(principal, () =>
        handleCreateProject(
          makeReq(
            'POST',
            '/v1/projects',
            JSON.stringify({ name: 'P', sandboxPath: outside })
          ),
          denied.res
        )
      );
      expect(denied.read().status).toBe(403);
      expect(createCalls).toBe(0);

      const allowed = makeRes();
      await runWithPrincipal(principal, () =>
        handleCreateProject(
          makeReq(
            'POST',
            '/v1/projects',
            JSON.stringify({ name: 'P', sandboxPath: join(root, 'proj') })
          ),
          allowed.res
        )
      );
      expect(allowed.read().status).toBe(201);
      expect(createCalls).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
      rmSync(dataRoot, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
