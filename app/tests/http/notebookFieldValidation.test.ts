/**
 * Issue #1126: 笔记创建/更新接口必须校验字段类型与枚举
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveDataSubDir,
  setUserDataDirOverride,
} from '@openliri/infra/environment';
import { notebookManager } from '@openliri/tool-code';

type Handlers =
  typeof import('../../src/infrastructure/http/handlers/notebook-handlers');

let root: string;
let notesDir: string;
let handlers: Handlers;
let noteId: string;
let mdId: string;
let mdPath: string;

function createReq(jsonBody: unknown): http.IncomingMessage {
  const payload = JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'POST',
    url: '/v1/notebooks',
    headers: {},
    on: (event: string, cb: (arg?: unknown) => void) => {
      (listeners[event] ??= []).push(cb);
      if (event === 'end') {
        queueMicrotask(() => {
          for (const handler of listeners['data'] ?? [])
            handler(Buffer.from(payload));
          for (const handler of listeners['end'] ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createRes(): {
  res: http.ServerResponse;
  read: () => { status: number; body: Record<string, unknown> };
} {
  const out = { status: 0, body: '' };
  const res = {
    writeHead: (code: number) => {
      out.status = code;
    },
    end: (chunk?: string) => {
      out.body = chunk ?? '';
    },
  } as unknown as http.ServerResponse;
  return {
    read: () => ({
      status: out.status,
      body: out.body ? (JSON.parse(out.body) as Record<string, unknown>) : {},
    }),
    res,
  };
}

async function listNotebooks(): Promise<
  Array<{
    id: string;
    path?: string;
    tags?: string[];
    source?: string;
    scope?: string;
  }>
> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq({}), r.res);
  return (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
    tags?: string[];
    source?: string;
    scope?: string;
  }>;
}

async function getNote(id: string): Promise<Record<string, unknown>> {
  const r = createRes();
  await handlers.handleGetNotebook(createReq({}), r.res, id);
  expect(r.read().status).toBe(200);
  return r.read().body.notebook as Record<string, unknown>;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-field-validation-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');

  const createResObj = createRes();
  await handlers.handleCreateNotebook(
    createReq({
      title: '字段校验笔记',
      content: 'body',
      tags: ['t1'],
      source: 'chat-save',
      scope: 'workspace',
    }),
    createResObj.res
  );
  expect(createResObj.read().status).toBe(200);
  noteId = (createResObj.read().body.notebook as { id: string }).id;

  mdPath = join(notesDir, 'field-md.md');
  writeFileSync(
    mdPath,
    '---\ntags: "alpha, beta"\nsource: "manual"\n---\n\nold body',
    'utf8'
  );
  mdId = (await listNotebooks()).find((n) => n.path === mdPath)!.id;
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('笔记字段类型校验 (#1126)', () => {
  it('创建接口非法字段类型/枚举返回 400 且不新增笔记', async () => {
    const beforeIds = (await listNotebooks()).map((n) => n.id).sort();
    const invalidBodies: Array<Record<string, unknown>> = [
      { title: 123 },
      { content: 123 },
      { tags: 123 },
      { tags: [1] },
      { tags: ['ok', 2] },
      { source: 1 },
      { source: 'bogus' },
      { scope: 2 },
      { scope: 'bogus' },
    ];
    for (const body of invalidBodies) {
      const r = createRes();
      await handlers.handleCreateNotebook(createReq(body), r.res);
      expect({ body, status: r.read().status }).toEqual({
        body,
        status: 400,
      });
    }
    expect((await listNotebooks()).map((n) => n.id).sort()).toEqual(beforeIds);
  });

  it('notebook 更新非法字段返回 400、字段不变且不生成快照', async () => {
    const invalidBodies: Array<Record<string, unknown>> = [
      { content: 123 },
      { title: 456 },
      { tags: 789 },
      { tags: [1] },
      { tags: ['ok', 2] },
      { source: 1 },
      { source: 'bogus' },
      { scope: 2 },
      { scope: 'bogus' },
    ];
    for (const body of invalidBodies) {
      const r = createRes();
      await handlers.handleUpdateNotebook(createReq(body), r.res, noteId);
      expect({ body, status: r.read().status }).toEqual({
        body,
        status: 400,
      });
    }

    const note = await getNote(noteId);
    expect(note).toMatchObject({
      title: '字段校验笔记',
      content: 'body',
      tags: ['t1'],
      source: 'chat-save',
      scope: 'workspace',
    });

    const snapshots = createRes();
    await handlers.handleListSnapshots(createReq({}), snapshots.res, noteId);
    expect(snapshots.read().status).toBe(200);
    expect(snapshots.read().body.snapshots).toEqual([]);
  });

  it('Markdown 更新非法 tags/content 返回 400 且文件不变', async () => {
    const original = readFileSync(mdPath, 'utf8');
    const invalidBodies: Array<Record<string, unknown>> = [
      { content: 'new body', tags: 123 },
      { content: 'new body', tags: [1] },
      { content: 'new body', tags: ['ok', 2] },
      { content: 123, tags: ['x'] },
    ];
    for (const body of invalidBodies) {
      const r = createRes();
      await handlers.handleUpdateNotebook(createReq(body), r.res, mdId);
      expect({ body, status: r.read().status }).toEqual({
        body,
        status: 400,
      });
    }
    expect(readFileSync(mdPath, 'utf8')).toBe(original);
  });

  it('合法字段更新保持原有行为', async () => {
    const r = createRes();
    await handlers.handleUpdateNotebook(
      createReq({
        title: '新标题',
        content: 'body2',
        tags: 'a, b',
        source: 'manual',
        scope: 'user',
      }),
      r.res,
      noteId
    );
    const body = r.read();
    expect(body.status).toBe(200);
    expect(body.body.notebook).toMatchObject({
      title: '新标题',
      content: 'body2',
      tags: ['a', 'b'],
      source: 'manual',
      scope: 'user',
    });
  });
});
