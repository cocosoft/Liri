import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'stream';
import type http from 'http';
import type { HandlerCtx } from '../../src/infrastructure/http/handlers/handler-utils';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let createCalls = 0;
let updateCalls = 0;
let saveRulesCalls = 0;
let createItemCalls = 0;
let getCalls = 0;
let deleteCalls = 0;
let boardCalls = 0;
let getRulesCalls = 0;
let updatePayloads: Array<Record<string, unknown>> = [];

const fakeStore = {
  create: () => {
    createCalls++;
    return { id: 'proj_created', name: 'P' };
  },
  get: () => {
    getCalls++;
    return { id: 'proj_x', name: 'P' };
  },
  update: (_id: string, updates: Record<string, unknown>) => {
    updateCalls++;
    updatePayloads.push(updates);
    return { id: 'proj_x', name: 'P', sandboxPath: '/safe', ...updates };
  },
  delete: () => {
    deleteCalls++;
    return true;
  },
  buildBoard: () => {
    boardCalls++;
    return { projectId: 'proj_x', columns: [] };
  },
  getRules: () => {
    getRulesCalls++;
    return '';
  },
  saveRules: () => {
    saveRulesCalls++;
  },
  createWorkItemFromTemplate: () => {
    createItemCalls++;
    return { id: 'item_1', title: 'T' };
  },
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspacePath: async () => '/tmp/fake-ws',
  getWorkspaceOpsPort: async () => ({
    getWorkspaceContext: async () => ({ getProjectStore: () => fakeStore }),
  }),
} as never);

const {
  handleCreateProject,
  handleGetProject,
  handleUpdateProject,
  handleDeleteProject,
  handleGetProjectBoard,
  handleGetProjectRules,
  handleUpdateProjectRules,
  handleCreateProjectWorkItem,
  handleDecomposeProject,
} = await import('../../src/infrastructure/http/handlers/workspaces-handlers');

const ctx = {
  readRequestBody: (req: http.IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    }),
} as unknown as HandlerCtx;

afterEach(() => {
  createCalls = 0;
  updateCalls = 0;
  saveRulesCalls = 0;
  createItemCalls = 0;
  getCalls = 0;
  deleteCalls = 0;
  boardCalls = 0;
  getRulesCalls = 0;
  updatePayloads = [];
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

function makeReq(body?: string): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf8')]
  );
  return Object.assign(stream, {
    method: 'POST',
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

describe('workspaces project handlers — 非法 projectId 纵深防御', () => {
  test('7 个带 projectId 端点非法 projectId 返回 400 且不触碰 store', async () => {
    const cases: Array<{
      name: string;
      run: (res: http.ServerResponse) => Promise<void>;
    }> = [
      {
        name: 'getProject',
        run: (res) => handleGetProject(ctx, makeReq(), res, 'ws1', '../evil'),
      },
      {
        name: 'updateProject',
        run: (res) =>
          handleUpdateProject(ctx, makeReq('{}'), res, 'ws1', '../evil'),
      },
      {
        name: 'deleteProject',
        run: (res) =>
          handleDeleteProject(ctx, makeReq(), res, 'ws1', '../evil'),
      },
      {
        name: 'board',
        run: (res) =>
          handleGetProjectBoard(ctx, makeReq(), res, 'ws1', '../evil'),
      },
      {
        name: 'getRules',
        run: (res) =>
          handleGetProjectRules(ctx, makeReq(), res, 'ws1', '../evil'),
      },
      {
        name: 'updateRules',
        run: (res) =>
          handleUpdateProjectRules(ctx, makeReq('{}'), res, 'ws1', '../evil'),
      },
      {
        name: 'createItem',
        run: (res) =>
          handleCreateProjectWorkItem(
            ctx,
            makeReq('{}'),
            res,
            'ws1',
            '../evil'
          ),
      },
    ];

    for (const c of cases) {
      const { res, read } = makeRes();
      await c.run(res);
      expect(read().status, c.name).toBe(400);
      const body = read().body as {
        error?: { message?: string };
      };
      expect(body.error?.message, c.name).toBe('非法 projectId');
    }
    expect(createCalls).toBe(0);
    expect(updateCalls).toBe(0);
    expect(saveRulesCalls).toBe(0);
    expect(createItemCalls).toBe(0);
    expect(getCalls).toBe(0);
    expect(deleteCalls).toBe(0);
    expect(boardCalls).toBe(0);
    expect(getRulesCalls).toBe(0);
  });
});

describe('workspaces project handlers — 非法 JSON 返回 400', () => {
  test('5 个写端点非法 JSON 均 400 且不调用 store', async () => {
    const cases: Array<{
      name: string;
      run: (res: http.ServerResponse) => Promise<void>;
    }> = [
      {
        name: 'createProject',
        run: (res) => handleCreateProject(ctx, makeReq('{bad'), res, 'ws1'),
      },
      {
        name: 'updateProject',
        run: (res) =>
          handleUpdateProject(ctx, makeReq('{bad'), res, 'ws1', 'proj_x'),
      },
      {
        name: 'updateRules',
        run: (res) =>
          handleUpdateProjectRules(ctx, makeReq('{bad'), res, 'ws1', 'proj_x'),
      },
      {
        name: 'createItem',
        run: (res) =>
          handleCreateProjectWorkItem(
            ctx,
            makeReq('{bad'),
            res,
            'ws1',
            'proj_x'
          ),
      },
      {
        name: 'decompose',
        run: (res) =>
          handleDecomposeProject(ctx, makeReq('{bad'), res, 'ws1', 'proj_x'),
      },
    ];
    for (const c of cases) {
      const { res, read } = makeRes();
      await c.run(res);
      expect(read().status, c.name).toBe(400);
    }
    expect(createCalls).toBe(0);
    expect(updateCalls).toBe(0);
    expect(saveRulesCalls).toBe(0);
    expect(createItemCalls).toBe(0);
  });
});

describe('workspaces project handlers — 字段白名单与类型校验', () => {
  test('create 非字符串 name / 非字符串数组 tags / 非法 template 返回 400', async () => {
    for (const body of [
      { name: 123 },
      { name: 'ok', tags: 'not-array' },
      { name: 'ok', tags: ['ok', 123] },
      { name: 'ok', template: 'bogus' },
      { name: 'ok', description: 123 },
    ]) {
      const { res, read } = makeRes();
      await handleCreateProject(ctx, makeReq(JSON.stringify(body)), res, 'ws1');
      expect(read().status, JSON.stringify(body)).toBe(400);
    }
    expect(createCalls).toBe(0);
  });

  test('update 白名单过滤 id/sandboxPath，非法 status/tags 返回 400', async () => {
    const inject = makeRes();
    await handleUpdateProject(
      ctx,
      makeReq(
        JSON.stringify({
          name: 'renamed',
          id: 'hacked',
          sandboxPath: '/evil',
          workItemIds: [],
        })
      ),
      inject.res,
      'ws1',
      'proj_x'
    );
    expect(inject.read().status).toBe(200);
    expect(updateCalls).toBe(1);
    expect(updatePayloads[0]).toEqual({ name: 'renamed' });

    updateCalls = 0;
    updatePayloads = [];
    for (const body of [
      { status: 'bogus' },
      { tags: 'x' },
      { tags: ['ok', 123] },
      { name: 123 },
      { template: 'bogus' },
    ]) {
      const { res, read } = makeRes();
      await handleUpdateProject(
        ctx,
        makeReq(JSON.stringify(body)),
        res,
        'ws1',
        'proj_x'
      );
      expect(read().status, JSON.stringify(body)).toBe(400);
    }
    expect(updateCalls).toBe(0);
  });

  test('rules content 非字符串返回 400；items 非字符串 title/非法 type 返回 400', async () => {
    const rulesRes = makeRes();
    await handleUpdateProjectRules(
      ctx,
      makeReq(JSON.stringify({ content: 123 })),
      rulesRes.res,
      'ws1',
      'proj_x'
    );
    expect(rulesRes.read().status).toBe(400);
    expect(saveRulesCalls).toBe(0);

    for (const body of [
      { title: 123 },
      { title: 'ok', description: 123 },
      { title: 'ok', type: 'bogus' },
    ]) {
      const { res, read } = makeRes();
      await handleCreateProjectWorkItem(
        ctx,
        makeReq(JSON.stringify(body)),
        res,
        'ws1',
        'proj_x'
      );
      expect(read().status, JSON.stringify(body)).toBe(400);
    }
    expect(createItemCalls).toBe(0);
  });
});
