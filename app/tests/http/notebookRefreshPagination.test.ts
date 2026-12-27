/**
 * Issue #1228: 刷新 .ipynb 不得重置时间导致分页排序漂移
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type http from 'http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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

function createReq(url: string, jsonBody?: unknown): http.IncomingMessage {
  const payload = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  return {
    method: 'GET',
    url,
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

async function listPage(
  offset: number
): Promise<Array<{ id: string; updatedAt: string }>> {
  const r = createRes();
  await handlers.handleListNotebooks(
    createReq(`/v1/notebooks?scope=workspace&limit=1&offset=${offset}`, {}),
    r.res
  );
  expect(r.read().status).toBe(200);
  return (r.read().body.notebooks ?? []) as Array<{
    id: string;
    updatedAt: string;
  }>;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'liri-notes-refresh-pagination-'));
  setUserDataDirOverride(root);
  notesDir = join(root, 'data', 'notebooks');
  mkdirSync(notesDir, { recursive: true });
  notebookManager.setNotebookDir(notesDir);
  handlers =
    await import('../../src/infrastructure/http/handlers/notebook-handlers');
});

afterAll(() => {
  setUserDataDirOverride(null);
  notebookManager.setNotebookDir(resolveDataSubDir('notebooks'));
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('Notebook 刷新时间与分页稳定 (#1228)', () => {
  it('连续分页请求顺序稳定且 updatedAt 不被刷新改写', async () => {
    const created: string[] = [];
    for (const title of ['WS1', 'WS2']) {
      const r = createRes();
      await handlers.handleCreateNotebook(
        createReq('/v1/notebooks', {
          title,
          content: title,
          scope: 'workspace',
        }),
        r.res
      );
      expect(r.read().status).toBe(200);
      created.push((r.read().body.notebook as { id: string }).id);
    }

    const firstPageIds: string[] = [];
    for (let round = 0; round < 4; round++) {
      const p1 = await listPage(0);
      const p2 = await listPage(1);
      expect(p1).toHaveLength(1);
      expect(p2).toHaveLength(1);
      expect(p1[0].id).not.toBe(p2[0].id);
      expect(new Set([p1[0].id, p2[0].id])).toEqual(new Set(created));
      firstPageIds.push(p1[0].id);
    }
    expect(new Set(firstPageIds).size).toBe(1);

    const p1 = await listPage(0);
    const p2 = await listPage(1);
    const all = [...p1, ...p2];
    const p1Again = await listPage(0);
    expect(p1Again[0].updatedAt).toBe(p1[0].updatedAt);
    const changed = all.find((n) => n.id === p1[0].id);
    const p1Third = await listPage(0);
    expect(changed?.updatedAt).toBe(p1Third[0].updatedAt);
  });
});
