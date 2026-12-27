import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'stream';
import type http from 'http';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let storeGetCalls = 0;

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => ({
      get: () => {
        storeGetCalls++;
        return null;
      },
    }),
    getProjectItemStore: async () => ({
      initialize: async () => {},
      needsMigration: () => false,
      list: async () => [],
      upsert: async () => {},
      delete: async () => {},
      close: async () => {},
    }),
  }),
  getProjectOpsPort: async () => ({
    getProjectArtifactStore: async () => ({
      list: () => [],
      save: () => {},
      delete: () => false,
    }),
    getProjectHistory: async () => [],
    persistImplicitEngine: async () => ({
      contexts: 0,
      deliverables: 0,
      hasGoal: false,
      registeredRequirements: 0,
    }),
  }),
} as never);

const {
  handleListArtifacts,
  handleEngineHook,
  handleGetSummaries,
  handleDeleteProjectFile,
  handleListProjectFiles,
  handleUploadProjectFile,
} =
  await import('../../src/infrastructure/http/handlers/project-artifact-handlers');

afterEach(() => {
  storeGetCalls = 0;
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
});

function makeReq(body?: string): http.IncomingMessage {
  const stream = Readable.from(
    body === undefined ? [] : [Buffer.from(body, 'utf8')]
  );
  return Object.assign(stream, {
    method: 'GET',
    url: '/v1/projects/../evil/x',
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

describe('project-artifact-handlers — 非法 projectId 纵深防御', () => {
  test('6 个端点非法 projectId 返回 400 且不触碰存储', async () => {
    const cases: Array<{
      name: string;
      run: (res: http.ServerResponse) => Promise<void>;
    }> = [
      {
        name: 'listArtifacts',
        run: (res) => handleListArtifacts(makeReq(), res, '../evil'),
      },
      {
        name: 'engineHook',
        run: (res) =>
          handleEngineHook(
            makeReq(JSON.stringify({ text: 'hello world' })),
            res,
            '../evil'
          ),
      },
      {
        name: 'getSummaries',
        run: (res) => handleGetSummaries(makeReq(), res, '../evil'),
      },
      {
        name: 'deleteFile',
        run: (res) =>
          handleDeleteProjectFile(makeReq(), res, '../evil', 'a.txt'),
      },
      {
        name: 'listFiles',
        run: (res) => handleListProjectFiles(makeReq(), res, '../evil'),
      },
      {
        name: 'uploadFile',
        run: (res) =>
          handleUploadProjectFile(
            makeReq(JSON.stringify({ filename: 'a.txt', data: 'YQ==' })),
            res,
            '../evil'
          ),
      },
    ];

    for (const c of cases) {
      const { res, read } = makeRes();
      await c.run(res);
      expect(read().status, c.name).toBe(400);
      expect(read().body.error, c.name).toBe('非法 projectId');
    }
    expect(storeGetCalls).toBe(0);
  });
});
