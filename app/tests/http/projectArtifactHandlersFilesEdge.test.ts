import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Readable } from 'stream';
import type http from 'http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runWithPrincipal } from '@openliri/kernel/identity/requestScope';
import { resolveScopedWorkspaceRoot } from '@openliri/infra/environment';
import * as coreAPIModule from '../../src/runtime/api/CoreAPIImpl';

const roots: string[] = [];
let sandboxPath = '';
let artifactDeleted = false;
let itemDeleteCalls = 0;
let itemArtifacts: Array<Record<string, unknown> & { id: string }> = [];
let projectStub: { id: string; sandboxPath: string } | null = null;
let historyCalls = 0;

const itemStore = {
  initialize: async () => {},
  list: async (kind?: string) => (kind === 'artifact' ? itemArtifacts : []),
  upsert: async () => {},
  delete: async () => {
    itemDeleteCalls++;
  },
  close: async () => {},
};
const artifactStore = {
  list: () => [],
  save: () => {},
  delete: () => artifactDeleted,
};

const getCoreAPISpy = spyOn(coreAPIModule, 'getCoreAPI').mockReturnValue({
  getWorkspaceOpsPort: async () => ({
    getProjectStore: async () => ({ get: () => projectStub }),
    getProjectItemStore: async () => itemStore,
    listProjectItemArtifacts: async () => itemArtifacts,
  }),
  getProjectOpsPort: async () => ({
    getProjectArtifactStore: async () => artifactStore,
    getProjectHistory: async () => {
      historyCalls++;
      return [
        {
          sessionId: 's1',
          dates: ['2026-12-27'],
          itemCount: 0,
          summary: '',
          items: [],
        },
      ];
    },
  }),
} as never);

const {
  handleDeleteArtifact,
  handleListArtifacts,
  handleUploadProjectFile,
  handleListProjectFiles,
  handleGetProjectHistory,
  handleDeleteProjectFile,
} =
  await import('../../src/infrastructure/http/handlers/project-artifact-handlers');

afterEach(() => {
  sandboxPath = '';
  artifactDeleted = false;
  itemDeleteCalls = 0;
  itemArtifacts = [];
  projectStub = null;
  historyCalls = 0;
});

afterAll(() => {
  getCoreAPISpy.mockRestore();
  for (const root of roots) {
    try {
      rmSync(root, { force: true, recursive: true });
    } catch {
      /* 清理失败不阻断 */
    }
  }
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'liri-project-files-edge-'));
  roots.push(root);
  return root;
}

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

describe('handleDeleteArtifact — 不存在构件 404', () => {
  test('两侧均不存在时返回 404 且不误报删除成功', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    artifactDeleted = false;
    itemArtifacts = [];
    const { res, read } = makeRes();
    await handleDeleteArtifact(
      makeReq('DELETE', '/v1/projects/proj_x/artifacts/missing'),
      res,
      'proj_x',
      'missing'
    );
    expect(read().status).toBe(404);
    expect(itemDeleteCalls).toBe(0);
  });

  test('items.db 存在该构件时删除并返回 200', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    artifactDeleted = false;
    itemArtifacts = [{ id: 'a1' }];
    const { res, read } = makeRes();
    await handleDeleteArtifact(
      makeReq('DELETE', '/v1/projects/proj_x/artifacts/a1'),
      res,
      'proj_x',
      'a1'
    );
    expect(read().status).toBe(200);
    expect(itemDeleteCalls).toBe(1);
  });
});

describe('handleGetProjectHistory — 项目存在性校验', () => {
  test('未知项目返回 404 且不查询历史', async () => {
    projectStub = null;
    const { res, read } = makeRes();
    await handleGetProjectHistory(
      makeReq('GET', '/v1/projects/proj_missing/history'),
      res,
      'proj_missing'
    );
    expect(read().status).toBe(404);
    expect(historyCalls).toBe(0);
  });

  test('已有项目正常返回历史', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const { res, read } = makeRes();
    await handleGetProjectHistory(
      makeReq('GET', '/v1/projects/proj_x/history'),
      res,
      'proj_x'
    );
    expect(read().status).toBe(200);
    expect(historyCalls).toBe(1);
  });
});

describe('handleDeleteProjectFile — 文件名校验', () => {
  test('合法含连续点的文件名可正常删除', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const filePath = join(sandboxPath, 'report..pdf');
    writeFileSync(filePath, 'x');
    const { res, read } = makeRes();
    await handleDeleteProjectFile(
      makeReq('DELETE', '/v1/projects/proj_x/files/report..pdf'),
      res,
      'proj_x',
      'report..pdf'
    );
    expect(read().status).toBe(200);
    expect(existsSync(filePath)).toBe(false);
  });

  test('冒号/控制字符文件名返回 400 且不触碰文件系统', async () => {
    for (const filename of ['a:b.txt', 'bad\u0000.txt']) {
      sandboxPath = makeRoot();
      projectStub = { id: 'proj_x', sandboxPath };
      const { res, read } = makeRes();
      await handleDeleteProjectFile(
        makeReq('DELETE', '/v1/projects/proj_x/files/x'),
        res,
        'proj_x',
        filename
      );
      expect(read().status, filename).toBe(400);
    }
  });
});

describe('handleUploadProjectFile — 大小上限/原子写入/同名策略 (#1494)', () => {
  const oldLimit = process.env['LIRI_PROJECT_UPLOAD_MAX_BYTES'];
  afterEach(() => {
    if (oldLimit === undefined) {
      delete process.env['LIRI_PROJECT_UPLOAD_MAX_BYTES'];
    } else {
      process.env['LIRI_PROJECT_UPLOAD_MAX_BYTES'] = oldLimit;
    }
  });

  test('超过可配置大小上限 ⇒ 413 且不落盘', async () => {
    process.env['LIRI_PROJECT_UPLOAD_MAX_BYTES'] = '8';
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const { res, read } = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({
          filename: 'big.bin',
          data: Buffer.from('123456789').toString('base64'),
        })
      ),
      res,
      'proj_x'
    );
    expect(read().status).toBe(413);
    expect(read().body.error).toMatch(/上限|limit/i);
    expect(existsSync(join(sandboxPath, '00_input', 'big.bin'))).toBe(false);
  });

  test('同名文件默认 409 且保留原文件；overwrite=true 才覆盖并原子落盘', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const input = join(sandboxPath, '00_input');
    mkdirSync(input, { recursive: true });
    const dest = join(input, 'same.txt');
    writeFileSync(dest, 'old');

    const conflict = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({
          filename: 'same.txt',
          data: Buffer.from('new').toString('base64'),
        })
      ),
      conflict.res,
      'proj_x'
    );
    expect(conflict.read().status).toBe(409);
    expect(readFileSync(dest, 'utf8')).toBe('old');
    expect(existsSync(dest)).toBe(true);

    const ok = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({
          filename: 'same.txt',
          data: Buffer.from('new').toString('base64'),
          overwrite: true,
        })
      ),
      ok.res,
      'proj_x'
    );
    expect(ok.read().status).toBe(200);
    expect(readFileSync(dest, 'utf8')).toBe('new');
    const leftovers = (await import('fs')).readdirSync(input);
    expect(leftovers.filter((n) => n.includes('.upload-'))).toEqual([]);
  });
});

describe('handleUploadProjectFile — 文件名校验', () => {
  test('允许合法含连续点的文件名', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const { res, read } = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({ filename: 'report..pdf', data: 'YQ==' })
      ),
      res,
      'proj_x'
    );
    expect(read().status).toBe(200);
    expect(existsSync(join(sandboxPath, '00_input', 'report..pdf'))).toBe(true);
  });

  test('空文件（data=""）允许上传并写入 0 字节文件', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const { res, read } = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({ filename: 'empty.txt', data: '' })
      ),
      res,
      'proj_x'
    );
    expect(read().status).toBe(200);
    const filePath = join(sandboxPath, '00_input', 'empty.txt');
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath).length).toBe(0);
  });

  test('非法 base64 返回 400 且不落盘', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    const { res, read } = makeRes();
    await handleUploadProjectFile(
      makeReq(
        'POST',
        '/v1/projects/proj_x/files',
        JSON.stringify({ filename: 'bad.bin', data: '!!!' })
      ),
      res,
      'proj_x'
    );
    expect(read().status).toBe(400);
    expect(existsSync(join(sandboxPath, '00_input', 'bad.bin'))).toBe(false);
  });

  test('拒绝 . / 冒号文件名返回 400 而非 500', async () => {
    for (const filename of ['.', 'a:b.txt']) {
      sandboxPath = makeRoot();
      projectStub = { id: 'proj_x', sandboxPath };
      const { res, read } = makeRes();
      await handleUploadProjectFile(
        makeReq(
          'POST',
          '/v1/projects/proj_x/files',
          JSON.stringify({ filename, data: 'YQ==' })
        ),
        res,
        'proj_x'
      );
      expect(read().status, filename).toBe(400);
    }
  });
});

describe('handleListArtifacts — items.db input/output 分类', () => {
  test('kind=input 仅返回 input，kind=output 仅返回 output', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    itemArtifacts = [
      {
        id: 'in1',
        projectId: 'proj_x',
        kind: 'artifact',
        type: 'artifact_input',
        title: '输入资料',
        content: 'c1',
        createdAt: '2026-12-27T00:00:00.000Z',
      },
      {
        id: 'out1',
        projectId: 'proj_x',
        kind: 'artifact',
        type: 'artifact',
        title: '输出成果',
        content: 'c2',
        createdAt: '2026-12-27T00:00:00.000Z',
      },
    ];

    const inputRes = makeRes();
    await handleListArtifacts(
      makeReq('GET', '/v1/projects/proj_x/artifacts?kind=input'),
      inputRes.res,
      'proj_x'
    );
    expect(inputRes.read().status).toBe(200);
    const inputItems = inputRes.read().body as unknown as Array<{
      id: string;
      kind: string;
    }>;
    expect(inputItems.map((i) => i.id)).toEqual(['in1']);
    expect(inputItems[0].kind).toBe('input');

    const outputRes = makeRes();
    await handleListArtifacts(
      makeReq('GET', '/v1/projects/proj_x/artifacts?kind=output'),
      outputRes.res,
      'proj_x'
    );
    expect(outputRes.read().status).toBe(200);
    const outputItems = outputRes.read().body as unknown as Array<{
      id: string;
      kind: string;
    }>;
    expect(outputItems.map((i) => i.id)).toEqual(['out1']);
    expect(outputItems[0].kind).toBe('output');
  });
});

describe('handleListProjectFiles — 隐藏/临时目录过滤口径', () => {
  test('跳过 . 与 _ 前缀目录（不展示也不遍历）', async () => {
    sandboxPath = makeRoot();
    projectStub = { id: 'proj_x', sandboxPath };
    mkdirSync(join(sandboxPath, 'visible'), { recursive: true });
    mkdirSync(join(sandboxPath, '.hidden'), { recursive: true });
    mkdirSync(join(sandboxPath, '.git'), { recursive: true });
    mkdirSync(join(sandboxPath, '_tmp'), { recursive: true });
    writeFileSync(join(sandboxPath, 'root.txt'), 'r');
    writeFileSync(join(sandboxPath, 'visible', 'c.txt'), 'c');
    writeFileSync(join(sandboxPath, '.hidden', 'a.txt'), 'a');
    writeFileSync(join(sandboxPath, '.git', 'config'), 'g');
    writeFileSync(join(sandboxPath, '_tmp', 'b.txt'), 'b');

    const { res, read } = makeRes();
    await handleListProjectFiles(
      makeReq('GET', '/v1/projects/proj_x/files'),
      res,
      'proj_x'
    );
    const { status, body } = read();
    expect(status).toBe(200);
    const files = (body.files as Array<{ name: string }>)
      .map((f) => f.name)
      .sort();
    expect(files).toEqual(['root.txt', 'visible/c.txt']);
    const dirs = (body.dirs as Array<{ name: string }>).map((d) => d.name);
    expect(dirs).toEqual(['visible']);
  });
});

describe('项目文件面 — 历史越界 sandbox 的纵深校验（#2326）', () => {
  test('已认证身份对租户根外项目：list/upload/delete 均 403 且不落盘', async () => {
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
      sandboxPath = outside;
      projectStub = { id: 'proj_x', sandboxPath };
      writeFileSync(join(outside, 'victim.txt'), 'v');

      const listRes = makeRes();
      await runWithPrincipal(principal, () =>
        handleListProjectFiles(
          makeReq('GET', '/v1/projects/proj_x/files'),
          listRes.res,
          'proj_x'
        )
      );
      expect(listRes.read().status).toBe(403);

      const uploadRes = makeRes();
      await runWithPrincipal(principal, () =>
        handleUploadProjectFile(
          makeReq(
            'POST',
            '/v1/projects/proj_x/files',
            JSON.stringify({ filename: 'x.txt', data: 'eA==' })
          ),
          uploadRes.res,
          'proj_x'
        )
      );
      expect(uploadRes.read().status).toBe(403);
      expect(existsSync(join(outside, '00_input', 'x.txt'))).toBe(false);

      const deleteRes = makeRes();
      await runWithPrincipal(principal, () =>
        handleDeleteProjectFile(
          makeReq('DELETE', '/v1/projects/proj_x/files/victim.txt'),
          deleteRes.res,
          'proj_x',
          'victim.txt'
        )
      );
      expect(deleteRes.read().status).toBe(403);
      expect(existsSync(join(outside, 'victim.txt'))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.LIRI_DATA_DIR;
      else process.env.LIRI_DATA_DIR = prev;
    }
  });
});
