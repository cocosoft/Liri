import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'stream';
import type http from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolveDataDir } from '@openliri/infra/environment';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

let projectExists = true;
let itemStoreCalls = 0;
let artifactStoreCalls = 0;
let upsertCalls = 0;
const sandboxDir = mkdtempSync(join(tmpdir(), 'liri-proj-handler-'));

const itemStore = {
  initialize: async () => {},
  upsert: async () => {
    upsertCalls++;
  },
  delete: async () => {},
  list: async () => [],
  close: async () => {},
};
const artifactStore = {
  list: () => [],
  save: () => {},
  delete: () => true,
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => ({
      get: () =>
        projectExists ? { id: 'proj_x', sandboxPath: sandboxDir } : null,
    }),
    getProjectItemStore: async () => {
      itemStoreCalls++;
      return itemStore;
    },
  }),
  getProjectOpsPort: async () => ({
    getProjectArtifactStore: async () => {
      artifactStoreCalls++;
      return artifactStore;
    },
    persistImplicitEngine: async () => ({
      contexts: 0,
      deliverables: 0,
      hasGoal: false,
      registeredRequirements: 0,
    }),
  }),
} as never);

const {
  handleSaveArtifact,
  handleDeleteArtifact,
  handleSaveProjectContext,
  handleEngineHook,
  handleUploadProjectFile,
} =
  await import('../../src/infrastructure/http/handlers/project-artifact-handlers');

afterEach(() => {
  projectExists = true;
  itemStoreCalls = 0;
  artifactStoreCalls = 0;
  upsertCalls = 0;
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  try {
    rmSync(sandboxDir, { force: true, recursive: true });
    rmSync(join(resolveDataDir(), 'projects', 'proj_x'), {
      force: true,
      recursive: true,
    });
  } catch {
    /* 清理失败不阻断 */
  }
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

describe('project-artifact-handlers — 项目存在性校验', () => {
  test('未知项目 POST /artifacts 返回 404 且不触碰存储', async () => {
    projectExists = false;
    const { res, read } = makeRes();
    await handleSaveArtifact(
      makeReq(
        'POST',
        '/v1/projects/proj_missing/artifacts',
        JSON.stringify({ title: 't', content: 'c', kind: 'output' })
      ),
      res,
      'proj_missing'
    );

    expect(read().status).toBe(404);
    expect(itemStoreCalls).toBe(0);
    expect(artifactStoreCalls).toBe(0);
  });

  test('未知项目 DELETE /artifacts/:id 返回 404 且不触碰存储', async () => {
    projectExists = false;
    const { res, read } = makeRes();
    await handleDeleteArtifact(
      makeReq('DELETE', '/v1/projects/proj_missing/artifacts/a1'),
      res,
      'proj_missing',
      'a1'
    );

    expect(read().status).toBe(404);
    expect(itemStoreCalls).toBe(0);
    expect(artifactStoreCalls).toBe(0);
  });

  test('已有项目合法保存仍返回 200', async () => {
    const { res, read } = makeRes();
    await handleSaveArtifact(
      makeReq(
        'POST',
        '/v1/projects/proj_x/artifacts',
        JSON.stringify({ title: 't', content: 'c', kind: 'output' })
      ),
      res,
      'proj_x'
    );

    expect(read().status).toBe(200);
    expect(upsertCalls).toBe(1);
  });
});

describe('project-artifact-handlers — 请求体解析与字段类型校验', () => {
  test('非法 JSON 请求体返回 400 而非 500', async () => {
    const cases: Array<{
      name: string;
      run: (res: http.ServerResponse) => Promise<void>;
    }> = [
      {
        name: 'saveArtifact',
        run: (res) =>
          handleSaveArtifact(
            makeReq('POST', '/v1/projects/proj_x/artifacts', '{bad'),
            res,
            'proj_x'
          ),
      },
      {
        name: 'saveContext',
        run: (res) =>
          handleSaveProjectContext(
            makeReq('POST', '/v1/projects/proj_x/context', '{bad'),
            res,
            'proj_x'
          ),
      },
      {
        name: 'engineHook',
        run: (res) =>
          handleEngineHook(
            makeReq('POST', '/v1/projects/proj_x/engine-hook', '{bad'),
            res,
            'proj_x'
          ),
      },
      {
        name: 'uploadFile',
        run: (res) =>
          handleUploadProjectFile(
            makeReq('POST', '/v1/projects/proj_x/files', '{bad'),
            res,
            'proj_x'
          ),
      },
    ];

    for (const c of cases) {
      const { res, read } = makeRes();
      await c.run(res);
      expect(read().status, c.name).toBe(400);
    }
  });

  test('非字符串字段返回 400 且不写入', async () => {
    const artifactRes = makeRes();
    await handleSaveArtifact(
      makeReq(
        'POST',
        '/v1/projects/proj_x/artifacts',
        JSON.stringify({ title: { bad: 1 }, content: 'c' })
      ),
      artifactRes.res,
      'proj_x'
    );
    expect(artifactRes.read().status).toBe(400);

    const contextRes = makeRes();
    await handleSaveProjectContext(
      makeReq(
        'POST',
        '/v1/projects/proj_x/context',
        JSON.stringify({ type: 'goal', content: 123 })
      ),
      contextRes.res,
      'proj_x'
    );
    expect(contextRes.read().status).toBe(400);

    const uploadRes = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({ filename: 123, data: 'YQ==' })
      ),
      uploadRes.res,
      'proj_x'
    );
    expect(uploadRes.read().status).toBe(400);
  });
});
