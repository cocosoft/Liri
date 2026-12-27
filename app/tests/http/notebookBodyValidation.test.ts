/**
 * Issue #977: 笔记写接口非法 JSON / 非对象请求体必须返回 400 且无副作用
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
let handlers: Handlers;
let mdPath: string;
let mdId: string;
let noteId: string;

function createRawReq(rawBody: string): http.IncomingMessage {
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
            handler(Buffer.from(rawBody));
          for (const handler of listeners['end'] ?? []) handler();
        });
      }
    },
  } as unknown as http.IncomingMessage;
}

function createReq(jsonBody: unknown): http.IncomingMessage {
  return createRawReq(JSON.stringify(jsonBody));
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

async function listNotebooks(): Promise<Array<{ id: string; path?: string }>> {
  const r = createRes();
  await handlers.handleListNotebooks(createReq({}), r.res);
  return (r.read().body.notebooks ?? []) as Array<{
    id: string;
    path?: string;
  }>;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-body-validation-'));
  setUserDataDirOverride(root);
  const notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');

  mdPath = join(notesDir, 'body-md.md');
  writeFileSync(mdPath, '# keep md', 'utf8');

  const createResObj = createRes();
  await handlers.handleCreateNotebook(
    createReq({ title: '请求体校验笔记', content: 'keep note' }),
    createResObj.res
  );
  expect(createResObj.read().status).toBe(200);
  noteId = (createResObj.read().body.notebook as { id: string }).id;

  const listed = await listNotebooks();
  mdId = listed.find((n) => n.path === mdPath)!.id;
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('笔记 HTTP 写接口请求体校验 (#977)', () => {
  it('非法 JSON 与非对象请求体统一返回 400 且不产生副作用', async () => {
    const beforeIds = (await listNotebooks()).map((n) => n.id).sort();
    const payloads = ['{bad json', 'null', '[]', '123', '"text"', 'true'];

    const endpoints: Array<{
      name: string;
      invoke: (raw: string) => Promise<number>;
    }> = [
      {
        name: 'create',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleCreateNotebook(createRawReq(raw), r.res);
          return r.read().status;
        },
      },
      {
        name: 'open-md',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleOpenMarkdown(createRawReq(raw), r.res);
          return r.read().status;
        },
      },
      {
        name: 'update-notebook',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleUpdateNotebook(createRawReq(raw), r.res, noteId);
          return r.read().status;
        },
      },
      {
        name: 'update-markdown',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleUpdateNotebook(createRawReq(raw), r.res, mdId);
          return r.read().status;
        },
      },
      {
        name: 'batch-delete',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleBatchDeleteNotebooks(createRawReq(raw), r.res);
          return r.read().status;
        },
      },
      {
        name: 'update-settings',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleUpdateNotebookSettings(createRawReq(raw), r.res);
          return r.read().status;
        },
      },
      {
        name: 'restore-trash',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleRestoreNotebookTrash(createRawReq(raw), r.res);
          return r.read().status;
        },
      },
      {
        name: 'rename',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleRenameNotebook(createRawReq(raw), r.res, mdId);
          return r.read().status;
        },
      },
      {
        name: 'move',
        invoke: async (raw) => {
          const r = createRes();
          await handlers.handleMoveNotebook(createRawReq(raw), r.res, mdId);
          return r.read().status;
        },
      },
    ];

    for (const payload of payloads) {
      for (const endpoint of endpoints) {
        const status = await endpoint.invoke(payload);
        expect({ endpoint: endpoint.name, payload, status }).toEqual({
          endpoint: endpoint.name,
          payload,
          status: 400,
        });
      }
    }

    const afterIds = (await listNotebooks()).map((n) => n.id).sort();
    expect(afterIds).toEqual(beforeIds);
    expect(readFileSync(mdPath, 'utf8')).toBe('# keep md');
  });
});
